import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/server';
import { and, eq } from 'drizzle-orm';
import { canonicalContextJson, createAuthUseCases, createMemorySliceUseCases, createProjectDocumentUseCases, createRequirementBaselineUseCases, createTaskService, createTestingUseCases } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { configuredRemoteMcpUrl } from '../dist/remote-mcp.js';
import { experienceWriteAuthorization, resolveRemoteMcpGrant } from '../dist/remote-mcp-authorization.js';
import { remoteMcpTools } from '../dist/remote-mcp-tools.js';
import { SearchRemoteMcpToolsInput } from '../dist/remote-mcp-tool-catalog.js';
import { remoteMcpRelease, serviceVersion } from '../dist/remote-mcp-release.js';
import { connectionPath, fixture, origin, password, resource } from './remote-connector-fixture.mjs';
import { insertProject, insertProjectMember, insertUser, racingDelivery } from './test-db.mjs';

test('single MCP calls only register their requested tool while the SDK owns negotiation and errors', async t => {
  const { db, owner, grant, mcp } = await fixture(t);
  const { token } = await grant(owner);
  const register = t.mock.method(McpServer.prototype, 'registerTool');
  const registrations = () => register.mock.calls.map(call => call.arguments[0]);
  const init = await mcp(token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Test', version: '1' } });
  assert.equal(init.body.result.capabilities.tools.listChanged, false);
  assert.deepEqual((await mcp(token, 'ping', {})).body.result, {});
  assert.deepEqual(registrations(), []);
  const conversion = t.mock.method(SearchRemoteMcpToolsInput['~standard'].jsonSchema, 'input');
  const listed = (await mcp(token, 'tools/list', {})).body.result.tools;
  assert.deepEqual(registrations().sort(), listed.map(tool => tool.name).sort());
  const firstConversions = conversion.mock.callCount();
  const metadata = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const modernListing = (await mcp(token, 'tools/list', { _meta: metadata },
    { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' })).body.result.tools;
  const inputs = tools => Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema]));
  assert.deepEqual(inputs(modernListing), inputs(listed));
  const second = (await mcp(token, 'tools/list', {})).body.result.tools;
  assert.deepEqual(second, listed);
  assert.equal(conversion.mock.callCount(), firstConversions);
  conversion.mock.restore();
  const grantForList = await resolveRemoteMcpGrant(db, token, resource);
  const expected = remoteMcpTools(db, grantForList, () => { throw Error('Listing tools must not execute them'); }, origin);
  for (const tool of expected) {
    const input = listed.find(item => item.name === tool.name).inputSchema;
    assert.deepEqual(input, tool.schema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }), tool.name);
  }
  register.mock.resetCalls();
  const modern = await mcp(token, 'tools/call', { _meta: metadata, name: 'search_tools', arguments: { query: 'list_tasks' } },
    { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'search_tools' });
  assert.equal(modern.body.result?.structuredContent.tools[0].name, 'list_tasks', JSON.stringify(modern.body));
  assert.deepEqual(registrations(), ['search_tools']);
  const invalid = (await mcp(token, 'tools/call', { name: 'list_projects', arguments: { limit: 0 } })).body;
  assert.ok(invalid.result?.isError || invalid.error?.code === -32602);
  assert.match(JSON.stringify(invalid), /limit/);
  const absent = (await mcp(token, 'tools/call', { name: 'create_team', arguments: {} })).body;
  assert.equal(absent.error?.code, -32602, JSON.stringify(absent));
  assert.deepEqual(registrations(), ['search_tools', 'list_projects']);
});

test('interleaved MCP calls isolate actors, selected projects, live roles, tool revisions and revocations', async t => {
  const { app, db, owner, member, project, other, grant, mcp } = await fixture(t);
  const full = await grant(owner, { projectCode: null, allowWorkspaceWrite: true, allowTaskWrite: true });
  const fixed = await grant(member, { allowTaskWrite: true });
  async function call(connection, name, args) {
    const { body, status } = await mcp(connection.token, 'tools/call', { name, arguments: args });
    assert.equal(status, 200);
    assert.equal(body.result?.isError, false, JSON.stringify(body));
    return body.result.structuredContent;
  }
  async function check(connection, user, role, selected, previous) {
    const projectCode = selected.code;
    const [ctx, found, listed, overview, connections] = await Promise.all([
      call(connection, 'get_connection_context', { projectCode, knownToolsetRevision: previous }),
      call(connection, 'search_tools', { projectCode, query: 'assign_task', includeSchema: true }),
      mcp(connection.token, 'tools/list', {}),
      call(connection, 'get_project_delivery_brief', { projectCode }),
      app.inject({ url: connectionPath, headers: connection.headers }),
    ]);
    assert.equal(ctx.userCode, user.code);
    assert.equal(ctx.role, role);
    assert.equal(ctx.projectCode, projectCode);
    assert.equal(ctx.allowTaskWrite, role !== 'viewer');
    assert.deepEqual(ctx.firstRead, { name: 'get_project_delivery_brief', arguments: { projectCode } });
    assert.equal(overview.project_code, projectCode);
    assert.equal(found.tools.length, role === 'owner' ? 1 : 0);
    const tools = listed.body.result.tools;
    assert.equal(tools.some(tool => tool.name === 'create_team'), role === 'owner');
    assert.equal(tools.some(tool => tool.name === 'create_task_draft'), role !== 'viewer');
    const revision = connections.json().data.find(row => row.code === connection.connection.code).toolsetRevision;
    assert.equal(ctx.connector.toolsetRevision, revision);
    assert.equal(ctx.connector.toolsetChanged, previous ? previous !== revision : null);
    if (ctx.connector.toolsetChanged) assert.match(ctx.nextStep, /tools\/list/);
    return revision;
  }
  async function crossProject() {
    const { body } = await mcp(fixed.token, 'tools/call', { name: 'get_project_delivery_brief', arguments: { projectCode: other.code } });
    assert.equal(body.result?.structuredContent.error.code, 'connector_project_mismatch', JSON.stringify(body));
  }
  const [fullRevision, fixedRevision] = await Promise.all([
    check(full, owner, 'owner', other), check(fixed, member, 'member', project), crossProject(),
  ]);
  assert.notEqual(fullRevision, fixedRevision);
  await db.update(schema.members).set({ role: 'viewer' }).where(and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, member.id)));
  const [retained, changed] = await Promise.all([
    check(full, owner, 'owner', project, fullRevision), check(fixed, member, 'viewer', project, fixedRevision), crossProject(),
  ]);
  assert.equal(retained, fullRevision);
  assert.notEqual(changed, fixedRevision);
  assert.equal((await app.inject({ method: 'DELETE', url: connectionPath + '/' + fixed.connection.code, headers: fixed.headers })).statusCode, 200);
  const [valid, revoked] = await Promise.all([
    call(full, 'get_project_delivery_brief', { projectCode: other.code }),
    mcp(fixed.token, 'tools/call', { name: 'get_project_delivery_brief', arguments: {} }),
  ]);
  assert.equal(valid.project_code, other.code);
  assert.equal(revoked.status, 401);
});

test('HTTP list_projects distinguishes first project setup, search, paging and a fixed grant without disclosing other projects', async t => {
  const { db, member, project, other, grant, mcp } = await fixture(t);
  await db.delete(schema.members).where(eq(schema.members.principal_id, member.id));
  const account = await grant(member, { projectCode: null });
  async function list(connection, args = {}) {
    const { status, body } = await mcp(connection.token, 'tools/call', { name: 'list_projects', arguments: args });
    assert.equal(status, 200);
    assert.equal(body.result?.isError, false, JSON.stringify(body));
    assert.ok(!JSON.stringify(body).includes(other.code));
    assert.ok(!JSON.stringify(body).includes(other.name));
    return body.result.structuredContent;
  }
  const first = await list(account);
  assert.deepEqual(first.items, []);
  assert.equal(first.total, 0);
  assert.equal(first.nextOffset, null);
  assert.equal(first.truncated, false);
  assert.match(first.nextStep, /团队与项目.*创建团队.*项目.*负责人.*加入.*list_projects/);
  assert.ok(first.nextStep.includes(origin + '/teams'));
  assert.doesNotMatch(first.nextStep, /分身|共享|query|offset/);
  await insertProjectMember(db, { project_id: project.id, principal_id: member.id, role: 'member',
    display_name: member.display_name, created_at: new Date().toISOString() });
  const available = await list(account);
  assert.deepEqual(available.items.map(row => row.projectCode), [project.code]);
  assert.match(available.nextStep, /projectCode.*get_connection_context.*search_tools/);
  assert.doesNotMatch(available.nextStep, /仅授权|创建团队/);
  const search = await list(account, { query: other.code });
  assert.equal(search.total, 0);
  assert.match(search.nextStep, /匹配.*query.*list_projects/);
  assert.doesNotMatch(search.nextStep, /团队与项目|分身/);
  const tail = await list(account, { query: 'connector', limit: 1, offset: 1 });
  assert.deepEqual(tail.items, []);
  assert.equal(tail.total, 1);
  assert.equal(tail.nextOffset, null);
  assert.equal(tail.truncated, false);
  assert.match(tail.nextStep, /保留.*offset.*list_projects/);
  assert.doesNotMatch(tail.nextStep, /创建团队|get_connection_context/);
  const fixed = await grant(member);
  assert.match((await list(fixed)).nextStep, /仅授权.*get_connection_context/);
  assert.match((await list(fixed, { query: other.code })).nextStep, /仅授权.*query/);
  await db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, project.id));
  const stale = await mcp(fixed.token, 'tools/call', { name: 'list_projects', arguments: {} });
  assert.equal(stale.status, 401);
  assert.deepEqual(stale.body, { error: 'invalid_token' });
  assert.deepEqual(await list(account), first);
});

test('sibling Agents with identical catalogs keep separate live project bindings under concurrent reads', async t => {
  const { db, owner, project, other, grant, mcp } = await fixture(t);
  async function bind(handle, selected) {
    const [agent] = await db.insert(schema.registeredAgents).values({
      principal_id: owner.id, handle: '@' + handle, handle_key: handle, display_name: handle,
    }).returning();
    await db.insert(schema.projectAgentBindings).values({ project_id: selected.id, agent_id: agent.id, created_by: owner.id });
    const { token } = await grant(owner, { agentCode: agent.code, projectCode: null });
    const call = async (name, args) => (await mcp(token, 'tools/call', { name, arguments: args })).body.result.structuredContent;
    return { agent, selected, call };
  }
  const left = await bind('first', project);
  const right = await bind('second', other);
  async function check({ agent, selected, call }, foreign) {
    const [context, visible, denied] = await Promise.all([
      call('get_connection_context', { projectCode: selected.code }),
      call('list_projects', {}),
      call('get_connection_context', { projectCode: foreign.code }),
    ]);
    assert.equal(context.agentCode, agent.code);
    assert.deepEqual(visible.items.map(row => row.projectCode), [selected.code]);
    assert.equal(denied.error.code, 'project_forbidden');
    assert.equal((await call(context.firstRead.name, context.firstRead.arguments)).project_code, selected.code);
    return context.connector.toolsetRevision;
  }
  const [first, second] = await Promise.all([check(left, other), check(right, project)]);
  assert.equal(first, second);
  const inbox = agent => agent.call('search_tools', { projectCode: agent.selected.code, query: '查看分身收件箱' });
  const ordinary = await grant(owner, { projectCode: null });
  const plain = await mcp(ordinary.token, 'tools/call', { name: 'search_tools',
    arguments: { projectCode: project.code, query: '查看分身收件箱' } });
  assert.deepEqual(plain.body.result.structuredContent.tools, []);
  assert.deepEqual((await inbox(left)).tools.map(tool => [tool.name, tool.readOnly]), [['poll_agent_inbox', false]]);
  await db.update(schema.projectAgentBindings).set({ enabled: false }).where(eq(schema.projectAgentBindings.agent_id, left.agent.id));
  const [missing, denied, stillAvailable, revokedInbox, activeInbox] = await Promise.all([
    left.call('list_projects', {}),
    left.call('get_project_delivery_brief', { projectCode: project.code }),
    check(right, project),
    inbox(left),
    inbox(right),
  ]);
  assert.deepEqual(missing.items, []);
  assert.equal(missing.total, 0);
  assert.match(missing.nextStep, /分身.*我的 Agent.*共享.*list_projects/);
  assert.doesNotMatch(missing.nextStep, /创建团队|\/teams/);
  for (const row of [project, other]) assert.ok(!JSON.stringify(missing).includes(row.code));
  const unmatched = await right.call('list_projects', { query: project.code });
  assert.equal(unmatched.total, 0);
  assert.match(unmatched.nextStep, /匹配.*query/);
  assert.ok(!JSON.stringify(unmatched).includes(project.code));
  assert.equal(denied.error.code, 'project_forbidden');
  assert.equal(revokedInbox.error.code, 'project_forbidden');
  assert.deepEqual(activeInbox.tools.map(tool => tool.name), ['poll_agent_inbox']);
  assert.equal(stillAvailable, second);
});

test('memory read turns bind receipts to the authenticated session or grant and preserve legacy reads', async t => {
  const { app, db, owner, project, grant, mcp } = await fixture(t);
  const actor = { principalCode: owner.code, projectCode: project.code };
  const text = '偏好使用双色表格。';
  await createMemorySliceUseCases(db).capture({ ...actor, sessionId: 'read-turn', eventId: 'personal',
    sourceText: text, parts: [{ kind: 'preference', applicability: 'project', text }] });
  const permitted = await grant(owner, { allowPersonalMemory: true });
  const limited = await grant(owner, { allowPersonalMemory: false });
  async function invoke(connection, name, args) {
    const reply = await mcp(connection.token, 'tools/call', { name, arguments: args });
    assert.equal(reply.status, 200);
    assert.ok(reply.body.result, JSON.stringify(reply.body));
    return reply.body.result;
  }
  const legacy = await invoke(permitted, 'read_memory_brief', { scope: 'personal' });
  assert.ok(legacy.structuredContent.data.some(row => row.text === text));
  assert.equal(legacy.structuredContent.receipt, undefined);

  const initial = await invoke(permitted, 'read_memory_brief', { scope: 'personal', turn: { goal: 'format' } });
  assert.equal(initial.isError, false, JSON.stringify(initial));
  assert.ok(initial.structuredContent.evidence.some(row => row.data.text === text));
  const turn = { goal: 'format', receipt: initial.structuredContent.receipt };
  const denied = await invoke(limited, 'read_memory_brief', { scope: 'personal', turn });
  assert.equal(denied.structuredContent.error.code, 'connector_personal_memory_forbidden');
  const foreign = await invoke(limited, 'finish_memory_read', { reason: 'sufficient', turn });
  assert.equal(foreign.isError, true);
  assert.ok(!JSON.stringify(foreign).includes(text));

  const sessionStep = (headers, payload) => app.inject({ method: 'POST',
    url: `/projects/${project.code}/memory/read-turn`, headers, payload });
  const start = { goal: 'format', action: { kind: 'brief', scope: 'personal' } };
  const session = await sessionStep(permitted.headers, start);
  assert.equal(session.statusCode, 200, session.body);
  const own = session.json().data;
  assert.ok(own.evidence.some(row => row.data.text === text));
  const end = { goal: 'format', receipt: own.receipt, action: { kind: 'finish', reason: 'sufficient' } };
  const crossed = await sessionStep({ ...limited.headers, 'x-tsp-memory-binding': permitted.connection.code }, end);
  assert.equal(crossed.statusCode, 403, crossed.body);
  assert.ok(!crossed.body.includes(text));
  const crossChannel = await sessionStep(permitted.headers, { ...end, receipt: turn.receipt });
  assert.equal(crossChannel.statusCode, 403, crossChannel.body);
  assert.ok(!crossChannel.body.includes(text));
  assert.equal((await sessionStep(permitted.headers, end)).json().data.status, 'finished');

  await db.update(schema.remoteMcpGrants).set({ allow_personal_memory: false })
    .where(eq(schema.remoteMcpGrants.code, permitted.connection.code));
  const downgraded = await invoke(permitted, 'finish_memory_read', { reason: 'sufficient', turn });
  assert.equal(downgraded.structuredContent.error.code, 'memory_read_turn_invalid');
  assert.ok(!JSON.stringify(downgraded).includes(text));
  const revoke = await app.inject({ method: 'DELETE', url: `${connectionPath}/${permitted.connection.code}`, headers: permitted.headers });
  assert.equal(revoke.statusCode, 200);
  const revoked = await mcp(permitted.token, 'tools/call', { name: 'finish_memory_read', arguments: { reason: 'sufficient', turn } });
  assert.equal(revoked.status, 401);
  assert.ok(!JSON.stringify(revoked.body).includes(text));
});

test('strict remote MCP advertises required flat arguments and enforces them at the protocol boundary', async t => {
  const { owner, grant, mcp } = await fixture(t, { captureEnabled: true, requireTurn: true });
  const { token } = await grant(owner, { allowProjectExperienceWrite: true, allowPersonalMemory: true });
  const tools = (await mcp(token, 'tools/list', {})).body.result.tools;
  const names = ['search_memory', 'read_memory_brief', 'read_memory_sources', 'read_project_material',
    'recall_experiences', 'propose_experience', 'record_experience_outcome', 'finish_memory_read'];
  for (const name of names) {
    const schema = tools.find(tool => tool.name === name).inputSchema;
    assert.ok(schema.required.includes('goal'), name);
    assert.equal(schema.properties.turn, undefined, name);
    if (name === 'finish_memory_read') assert.ok(schema.required.includes('receipt'));
  }
  assert.ok(!tools.some(tool => tool.name === 'read_memory_document'));
  const call = async (name, args) => (await mcp(token, 'tools/call', { name, arguments: args })).body;
  for (const args of [{ scope: 'project' }, { scope: 'project', turn: { goal: 'context' } }]) {
    const missing = await call('read_memory_brief', args);
    assert.ok(missing.error || missing.result?.isError);
    assert.match(JSON.stringify(missing), /goal/);
  }
  const unfinished = await call('finish_memory_read', { goal: 'context', reason: 'clarify' });
  assert.ok(unfinished.error || unfinished.result?.isError);
  assert.match(JSON.stringify(unfinished), /receipt/);
  const started = await call('read_memory_brief', { scope: 'project', goal: 'context' });
  assert.equal(started.result.isError, false, JSON.stringify(started));
  const finished = await call('finish_memory_read', { goal: 'context', receipt: started.result.structuredContent.receipt, reason: 'clarify' });
  assert.equal(finished.result.structuredContent.status, 'clarify');
});

test('remote memory read turns require an explicit scope and expand current revisions while preserving ordinary historical reads', async t => {
  const { db, owner, project, grant, mcp } = await fixture(t);
  const docs = createProjectDocumentUseCases(db);
  const title = 'PoolTimeout review';
  const content = '池😀连接探针：实际等待时间。';
  const created = await docs.createDocument({ principalCode: owner.code, projectCode: project.code, title, content, kind: 'doc' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const documentCode = created.data.document_code;
  const source = (await docs.getDocument(documentCode, owner.code)).data.revisions[0].revision_code;
  const { token } = await grant(owner);
  async function call(name, args) {
    const { body } = await mcp(token, 'tools/call', { name, arguments: args });
    assert.equal(body.result?.isError, false, JSON.stringify(body));
    return body.result.structuredContent;
  }
  for (const [name, args] of [['search_memory', { query: title }], ['read_memory_sources', { sources: [source] }]]) {
    const legacy = await call(name, args);
    assert.ok(legacy.data.some(row => row.source === source));
    const missingScope = await mcp(token, 'tools/call', { name, arguments: { ...args, turn: { goal: 'diagnosis' } } });
    assert.equal(missingScope.body.result.structuredContent.error.code, 'invalid_request');
  }
  const search = () => call('search_memory', { scope: 'project', query: title, goal: 'diagnosis' });
  const found = await search();
  assert.ok(found.evidence.some(row => row.source === source));
  for (const invalid of [{ receipt: found.receipt }, { goal: 'diagnosis', turn: { goal: 'diagnosis' } }]) {
    const rejected = await mcp(token, 'tools/call', { name: 'search_memory', arguments: { scope: 'project', query: title, ...invalid } });
    const error = rejected.body.result.structuredContent.error;
    assert.equal(error.code, 'invalid_request');
    assert.match(error.message, invalid.turn ? /turn/ : /goal/);
  }
  const page = await call('read_project_material', { sourceCitation: source, offset: 0, limit: 3,
    turn: { goal: 'diagnosis', receipt: found.receipt } });
  assert.equal(page.evidence[0].data.text, content.slice(0, 3));
  assert.equal(page.evidence[0].data.range.unit, 'utf16');
  assert.equal(page.evidence[0].data.range.nextOffset, 3);
  const done = await call('finish_memory_read', { reason: 'sufficient', goal: 'diagnosis', receipt: page.receipt });
  assert.equal(done.status, 'finished');

  const beforeEdit = await search();
  const verified = await call('read_memory_sources', { sources: [source], scope: 'project',
    turn: { goal: 'diagnosis', receipt: beforeEdit.receipt } });
  assert.ok(verified.evidence.some(row => row.source === source));
  const revised = await docs.reviseDocument({ principalCode: owner.code, documentCode, baseRevision: 1,
    title, content: '已改为根据当日新探针核验。', changeSummary: 'Replace old evidence' });
  assert.equal(revised.ok, true, JSON.stringify(revised));
  const historic = await call('read_project_material', { sourceCitation: source });
  assert.equal(historic.body, content);
  assert.equal(historic.current, false);
  const stale = await call('read_project_material', { sourceCitation: source,
    turn: { goal: 'diagnosis', receipt: verified.receipt } });
  assert.deepEqual(stale.evidence, []);
  assert.ok(!JSON.stringify(stale).includes(content));
});

test('experience writes require explicit scope grants, current project rights and the capture service', async t => {
  const { db, app, owner, member, project, other, grant, mcp } = await fixture(t, { captureEnabled: true });
  const broad = await grant(owner, { allowWorkspaceWrite: true, allowTaskWrite: true, allowPersonalMemory: true });
  const personal = await grant(owner, { allowPersonalMemory: true, allowPersonalExperienceWrite: true });
  const shared = await grant(member, { allowProjectExperienceWrite: true });
  const path = '/projects/' + project.code + '/memory/experiences/';
  const conditions = { system: 'queue-worker', version: '3.1', symptom: 'cold start timeout' };
  const quote = 'queue-worker 3.1: cold start timeout. Check queue startup timing once. QA observed a timeout after a cold start.';
  const memory = createMemorySliceUseCases(db);
  await memory.capture({ principalCode: owner.code, projectCode: project.code, sessionId: 'experience', eventId: 'probe',
    sourceText: quote, parts: [{ kind: 'discussion', text: quote }] });
  const evidence = await memory.search({ principalCode: owner.code, projectCode: project.code, scope: 'project', query: quote });
  const source = evidence.find(row => row.text === quote).source;
  const proposal = { eventId: 'observation-a', conditions, recommendation: 'Check queue startup timing',
    observation: quote, evidence: [{ kind: 'memory', source, quote }] };
  const methods = async client => (await mcp(client.token, 'tools/list', {})).body.result.tools.map(tool => tool.name);
  const invoke = async (client, name, args) => (await mcp(client.token, 'tools/call', { name, arguments: args })).body;
  const post = (headers, operation, payload) => app.inject({ method: 'POST', url: path + operation, headers, payload });
  assert.ok(!(await methods(broad)).includes('propose_experience'));
  assert.ok((await methods(broad)).includes('recall_experiences'));
  for (const client of [personal, shared]) {
    const visible = await methods(client);
    for (const name of ['propose_experience', 'record_experience_outcome']) assert.ok(visible.includes(name));
    assert.ok(!visible.includes('manage_experience'));
  }
  const privateWrite = await invoke(personal, 'propose_experience', { scope: 'personal', ...proposal });
  assert.equal(privateWrite.result?.isError, false, JSON.stringify(privateWrite));
  const own = privateWrite.result.structuredContent;
  assert.equal(own.recallPaused, true);
  assert.equal(own.recommendation, undefined);
  const changeRecall = (action, headers = personal.headers) => app.inject({ method: 'POST', headers, payload: {},
    url: '/projects/' + project.code + '/memory/management/experience-recall/' + action });
  const defaultOff = await invoke(personal, 'recall_experiences', { scope: 'personal', conditions });
  assert.deepEqual(defaultOff.result.structuredContent.data, []);
  assert.equal((await changeRecall('enable', shared.headers)).statusCode, 403);
  const enabled = await changeRecall('enable');
  assert.equal(enabled.statusCode, 200, enabled.body);
  assert.equal(enabled.json().data.experienceRecallEnabled, true);
  const otherStatus = await app.inject({ url: '/projects/' + other.code + '/memory/management', headers: personal.headers });
  assert.equal(otherStatus.statusCode, 200, otherStatus.body);
  assert.equal(otherStatus.json().data.experienceRecallEnabled, false);
  const privateSource = await invoke(personal, 'read_memory_sources', { sources: [own.source], scope: 'personal' });
  assert.equal(privateSource.result.structuredContent.data[0].experience, own.experience);
  const limitedSources = await invoke(shared, 'read_memory_sources', { sources: [own.source], scope: 'project' });
  assert.deepEqual(limitedSources.result.structuredContent.data, []);
  const wrong = await invoke(personal, 'propose_experience', { scope: 'project', ...proposal });
  assert.ok(wrong.error || wrong.result.isError);
  const hidden = await invoke(shared, 'recall_experiences', { scope: 'personal', conditions });
  assert.ok(hidden.error || hidden.result.isError);
  const personalRead = await post(personal.headers, 'read', { scope: 'personal', experience: own.experience });
  assert.equal(personalRead.json().data.source, own.source);
  const otherUser = await post(shared.headers, 'read', { scope: 'personal', experience: own.experience });
  assert.ok(!otherUser.body.includes(own.source));
  const directToken = await post({ authorization: 'Bearer ' + personal.token }, 'list', { scope: 'personal' });
  assert.equal(directToken.statusCode, 401);

  const created = await invoke(shared, 'propose_experience', { scope: 'project', ...proposal });
  assert.equal(created.result?.isError, false, JSON.stringify(created));
  const item = created.result.structuredContent;
  const target = { scope: 'project', experience: item.experience };
  const found = await invoke(shared, 'recall_experiences', { scope: 'project', conditions, goal: 'diagnosis' });
  assert.equal(found.result?.isError, false, JSON.stringify(found));
  const turn = { goal: 'diagnosis', receipt: found.result.structuredContent.receipt };
  const outcome = await invoke(shared, 'record_experience_outcome', { ...target, expectedRevision: item.revision,
    eventId: 'repeated-probe', outcome: 'support', observation: quote, evidence: proposal.evidence, ...turn });
  assert.equal(outcome.result?.isError, false, JSON.stringify(outcome));
  assert.ok(outcome.result.structuredContent.evidence.some(row => row.data.experience === item.experience));
  assert.ok(outcome.result.structuredContent.remaining.calls < found.result.structuredContent.remaining.calls);
  const sourceTurn = await invoke(shared, 'read_memory_sources', { scope: 'project', sources: [item.source],
    turn: { goal: 'diagnosis', receipt: outcome.result.structuredContent.receipt } });
  assert.ok(sourceTurn.result.structuredContent.evidence.some(row => row.source === item.source && row.data.experience === item.experience));
  const paused = await changeRecall('pause');
  assert.equal(paused.statusCode, 200, paused.body);
  assert.equal(paused.json().data.experienceRecallEnabled, false);
  const pausedSource = await invoke(shared, 'read_memory_sources', { scope: 'project', sources: [item.source],
    turn: { goal: 'diagnosis', receipt: sourceTurn.result.structuredContent.receipt } });
  assert.deepEqual(pausedSource.result.structuredContent.evidence, []);
  assert.deepEqual(pausedSource.result.structuredContent.expanded, []);
  const writeReceipt = await invoke(shared, 'record_experience_outcome', { ...target, expectedRevision: item.revision,
    eventId: 'paused-probe', outcome: 'support', observation: quote, evidence: proposal.evidence, goal: 'diagnosis' });
  assert.equal(writeReceipt.result.structuredContent.evidence[0].kind, 'write_receipt');
  assert.equal(writeReceipt.result.structuredContent.evidence[0].data.state, undefined);
  assert.deepEqual((await post(shared.headers, 'search', { scope: 'project', conditions })).json().data, []);
  assert.ok((await post(personal.headers, 'history', target)).json().data.some(row => row.source === item.source));
  const original = await invoke(shared, 'read_memory_sources', { scope: 'project', sources: [source] });
  assert.ok(original.result.structuredContent.data.some(row => row.source === source));
  assert.equal((await changeRecall('enable')).statusCode, 200);
  assert.equal((await post(shared.headers, 'search', { scope: 'project', conditions })).json().data[0].source, item.source);
  const manage = { ...target, eventId: 'moderate', expectedRevision: item.revision, operation: 'withdraw', reason: 'Owner retired the workaround.' };
  assert.ok((await post(shared.headers, 'manage', manage)).statusCode >= 400);
  assert.ok((await post(personal.headers, 'list', { scope: 'project' })).json().data.some(row => row.source === item.source));
  const correction = await post(personal.headers, 'manage', { ...manage, eventId: 'correct', operation: 'correct',
    reason: 'Clarify when to run the probe.', recommendation: 'Check queue startup timing once.' });
  assert.equal(correction.statusCode, 200, correction.body);
  const current = correction.json().data;
  const currentOnly = await invoke(shared, 'read_memory_sources', { scope: 'project', sources: [item.experience, item.source, current.source] });
  assert.deepEqual(currentOnly.result.structuredContent.data.map(row => row.source), [current.source]);
  const staleTurn = await invoke(shared, 'read_memory_sources', { scope: 'project', sources: [item.source],
    turn: { goal: 'diagnosis', receipt: sourceTurn.result.structuredContent.receipt } });
  assert.deepEqual(staleTurn.result.structuredContent.evidence, []);
  const withdrawn = await post(personal.headers, 'manage', { ...manage, expectedRevision: current.revision });
  assert.equal(withdrawn.statusCode, 200, withdrawn.body);
  assert.equal(withdrawn.json().data.state, 'withdrawn');
  assert.ok((await post(personal.headers, 'history', target)).json().data.some(row => row.source === item.source));
  await db.update(schema.members).set({ role: 'viewer' }).where(and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, member.id)));
  assert.ok(!(await methods(shared)).includes('record_experience_outcome'));
  const lost = await invoke(shared, 'propose_experience', { scope: 'project', ...proposal, eventId: 'later' });
  assert.ok(lost.error || lost.result.isError);
  const viewerPrivate = await grant(member, { allowPersonalMemory: true, allowPersonalExperienceWrite: true });
  const viewerNote = await invoke(viewerPrivate, 'propose_experience', { scope: 'personal', ...proposal, eventId: 'viewer-private' });
  assert.equal(viewerNote.result?.isError, false, JSON.stringify(viewerNote));
  assert.notEqual(viewerNote.result.structuredContent.experience, own.experience);
  const snapshot = await resolveRemoteMcpGrant(db, viewerPrivate.token, resource);
  const cached = remoteMcpTools(db, snapshot, () => { throw new Error('Unexpected HTTP bridge'); }, origin, undefined, true,
    experienceWriteAuthorization(snapshot, viewerPrivate.token, resource)).find(tool => tool.name === 'propose_experience');
  assert.ok(cached);
  const retire = await app.inject({ method: 'DELETE', url: connectionPath + '/' + viewerPrivate.connection.code, headers: viewerPrivate.headers });
  assert.equal(retire.statusCode, 200);
  await assert.rejects(cached.execute({ scope: 'personal', ...proposal, eventId: 'stale-catalogue' }),
    { code: 'connector_experience_write_forbidden' });
  assert.deepEqual(await db.select({ key: schema.memoryExperienceEvents.event_key }).from(schema.memoryExperienceEvents)
    .where(eq(schema.memoryExperienceEvents.event_key, 'stale-catalogue')), []);
  await db.update(schema.remoteMcpGrants).set({ allow_personal_experience_write: false }).where(eq(schema.remoteMcpGrants.code, personal.connection.code));
  assert.ok(!(await methods(personal)).includes('propose_experience'));
  const downgraded = await invoke(personal, 'propose_experience', { scope: 'personal', ...proposal, eventId: 'after-downgrade' });
  assert.ok(downgraded.error || downgraded.result.isError);
  const revoked = await app.inject({ method: 'DELETE', url: connectionPath + '/' + personal.connection.code, headers: personal.headers });
  assert.equal(revoked.statusCode, 200);
  assert.equal((await mcp(personal.token, 'tools/list', {})).status, 401);
});

test('a connection with personal reads and shared writes cannot publish a private recommendation using an unrelated public citation', async t => {
  const { db, owner, member, project, grant, mcp } = await fixture(t, { captureEnabled: true });
  await db.update(schema.projects).set({ experience_recall_enabled: true }).where(eq(schema.projects.id, project.id));
  const writer = await grant(owner, { allowPersonalMemory: true, allowProjectExperienceWrite: true });
  const reader = await grant(member, { allowPersonalMemory: false });
  const actor = { principalCode: owner.code, projectCode: project.code };
  const conditions = { system: 'queue-worker', version: '3.1', symptom: 'cold start timeout' };
  const privateText = 'Consult my confidential bluebird notes before restarting.';
  const publicText = 'queue-worker 3.1: cold start timeout. The release log records the timeout.';
  const memory = createMemorySliceUseCases(db);
  for (const [kind, text] of [['preference', privateText], ['discussion', publicText]]) {
    await memory.capture({ ...actor, sessionId: 'evidence-isolation', eventId: kind, sourceText: text,
      parts: [{ kind, text, ...(kind === 'preference' ? { applicability: 'project' } : {}) }] });
  }
  const invoke = async (connection, name, args) => (await mcp(connection.token, 'tools/call', { name, arguments: args })).body.result;
  const privateRows = await invoke(writer, 'read_memory_brief', { scope: 'personal' });
  assert.ok(privateRows.structuredContent.data.some(row => row.text === privateText));
  const publicRows = await invoke(reader, 'search_memory', { scope: 'project', query: publicText });
  const source = publicRows.structuredContent.data.find(row => row.text === publicText).source;
  for (const [field, attempt] of [
    ['recommendation', { conditions, recommendation: privateText }],
    ['symptom', { conditions: { ...conditions, symptom: privateText }, recommendation: publicText }],
  ]) {
    const refused = await invoke(writer, 'propose_experience', { eventId: 'cross-scope-' + field, scope: 'project',
      ...attempt, observation: publicText, evidence: [{ kind: 'memory', source, quote: publicText }] });
    assert.equal(refused.isError, true, JSON.stringify(refused));
    assert.equal(refused.structuredContent.error.code, 'memory_experience_evidence_invalid');
    const recalled = await invoke(reader, 'recall_experiences', { scope: 'project', conditions: attempt.conditions });
    assert.equal(recalled.isError, false, JSON.stringify(recalled));
    assert.deepEqual(recalled.structuredContent.data, []);
    assert.ok(!JSON.stringify(recalled).includes(privateText));
  }
});

test('read-only memory installations expose experience recall without HTTP or MCP mutations', async t => {
  const { app, owner, project, grant, mcp } = await fixture(t, { captureEnabled: false });
  const client = await grant(owner, { allowProjectExperienceWrite: true });
  const names = (await mcp(client.token, 'tools/list', {})).body.result.tools.map(tool => tool.name);
  assert.ok(names.includes('recall_experiences'));
  assert.ok(!names.includes('propose_experience'));
  const path = '/projects/' + project.code + '/memory/experiences/';
  const read = await app.inject({ method: 'POST', url: path + 'list', headers: client.headers, payload: { scope: 'project' } });
  assert.equal(read.statusCode, 200, read.body);
  for (const op of ['propose', 'outcome', 'manage']) {
    assert.equal((await app.inject({ method: 'POST', url: path + op, headers: client.headers, payload: {} })).statusCode, 404);
  }
});

async function taskWriter({ grant, project, mcp }, actor) {
  const { token, connection } = await grant(actor, { projectCode: null, allowTaskWrite: true });
  const invoke = async (name, args) => {
    const response = await mcp(token, 'tools/call', { name, arguments: { projectCode: project.code, ...args } });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.ok(response.body.result, JSON.stringify(response.body));
    return response.body.result;
  };
  return {
    connection, invoke,
    async call(name, args) {
      const result = await invoke(name, args);
      assert.equal(result.isError, false, JSON.stringify(result));
      return result.structuredContent;
    },
    async rejects(name, args, code) {
      const result = await invoke(name, args);
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.equal(result.structuredContent.error.code, code, JSON.stringify(result));
    },
  };
}

async function claimFixtureTask(f, acceptance) {
  const { owner, member, feature } = f;
  const connect = actor => taskWriter(f, actor);
  const manager = await connect(owner);
  const builder = await connect(member);
  const created = await manager.call('create_task_draft', { feature_code: feature.code, title: 'Exercise task completion',
    idempotency_key: 'fixture-task', acceptance });
  const assigned = await manager.call('assign_task', { task_code: created.task_code,
    base_snapshot: created.base_snapshot, assignee_principal_code: member.code });
  const active = await builder.call('claim_task', { task_code: assigned.task_code, base_snapshot: assigned.base_snapshot,
    workspace_url: 'https://executor.example.test/approval-fixture', git_base: 'a'.repeat(40) });
  return { manager, builder, active, connect };
}

test('HTTP MCP cancellation invalidates the old Run and preserves prior evidence', async t => {
  const f = await fixture(t);
  const { app, db, member, owner, project } = f;
  const { manager, builder, active } = await claimFixtureTask(f, [{ id: 'AC-1', text: 'Open the report' }]);
  const { task_code, run_code } = active;
  const [task] = await db.select().from(schema.tasks).where(eq(schema.tasks.code, task_code));
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.code, run_code));
  const auth = await createAuthUseCases(db).loginWithPassword(member.account, password, 'Run fixture device');
  assert.equal(auth.ok, true, JSON.stringify(auth.error));
  const deviceCall = (url, payload) => app.inject({
    method: 'POST', url, headers: { authorization: 'Bearer ' + auth.data.device_token }, payload,
  }).then(response => response.json());
  const issued = await deviceCall(`/runs/${run_code}/lease`, { execution_epoch: run.execution_epoch });
  assert.equal(issued.ok, true, JSON.stringify(issued.error));
  const execution = { lease_token: issued.data.lease_token, execution_epoch: issued.data.execution_epoch };
  const started = await deviceCall(`/runs/${run_code}/sessions`, {
    ...execution, start_key: 'cancel-fixture', agent_command: 'fixture command',
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const stateUrl = `/agent-sessions/${started.data.session_code}/state`;
  const heartbeat = await deviceCall(stateUrl, { ...execution, status: 'running', last_output: 'Retained output' });
  assert.equal(heartbeat.ok, true, JSON.stringify(heartbeat));
  const now = new Date().toISOString();
  const [priorEvidence] = await db.insert(schema.evidences).values({
    task_id: task.id, run_id: run.id, type: 'manual', result: 'pass', summary: 'Evidence from before cancellation', recorded_at: now,
  }).returning();

  const before = await manager.call('get_task_workflow', { task_code });
  assert.equal(before.status, 'running');
  assert.equal(before.base_snapshot, before.execution.base_snapshot);
  assert.equal(before.url, origin + '/projects/' + project.code + '/board?task=' + task_code);
  assert.equal(before.execution.run_code, run_code);
  assert.equal(before.execution.can_cancel_execution, true);
  assert.equal(before.execution.cancellation_requires_confirmation, true);
  const cancel = { task_code, base_snapshot: before.execution.base_snapshot, reason: 'Work no longer required',
    idempotency_key: 'cancel-old-run' };
  await builder.rejects('cancel_task', { ...cancel, confirm_active: true }, 'project_forbidden');
  await manager.rejects('cancel_task', { ...cancel, base_snapshot: cancel.base_snapshot - 1, confirm_active: true }, 'base_snapshot_mismatch');
  await manager.rejects('cancel_task', cancel, 'task_execution_confirmation_required');
  assert.equal((await manager.call('get_task', { task_code })).status, 'running');

  assert.equal(run.execution_epoch, 0);
  await db.update(schema.runLeases).set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
    .where(eq(schema.runLeases.run_id, run.id));
  const expired = await manager.call('get_task_workflow', { task_code });
  assert.equal(expired.execution.execution_health, 'expired');
  assert.equal(expired.execution.cancellation_requires_confirmation, true);
  await manager.rejects('cancel_task', cancel, 'task_execution_confirmation_required');

  const request = { ...cancel, confirm_active: true };
  const cancelled = await manager.call('cancel_task', request);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.base_snapshot, before.execution.base_snapshot + 1);
  assert.deepEqual(await manager.call('cancel_task', request), cancelled);

  const after = await manager.call('get_task', { task_code });
  assert.equal(after.status, 'cancelled');
  assert.equal(after.runs.find(row => row.run_code === run_code)?.status, 'cancelled');
  assert.deepEqual(after.evidences.map(row => row.evidence_code), [priorEvidence.code]);

  await builder.rejects('submit_task_evidence', {
    task_code, run_code, base_snapshot: after.base_snapshot,
    artifact: { kind: 'report', uri: 'https://executor.example.test/approval-fixture/report', content_hash: 'a'.repeat(64) },
    evidence: { result: 'pass', acceptance_refs: ['AC-1'], summary: 'Delayed result from the cancelled Run' },
  }, 'run_inactive');
  const lateHeartbeat = await deviceCall(stateUrl, { ...execution, status: 'finished', last_output: 'Late output' });
  assert.equal(lateHeartbeat.ok, false);
  assert.equal(lateHeartbeat.error.code, 'run_inactive');
  const afterLateSubmit = await manager.call('get_task', { task_code });
  assert.equal(afterLateSubmit.status, 'cancelled');
  assert.equal(afterLateSubmit.base_snapshot, after.base_snapshot);
  assert.deepEqual(afterLateSubmit.artifacts, []);
  assert.deepEqual(afterLateSubmit.evidences.map(row => row.evidence_code), [priorEvidence.code]);

  const [retainedTask] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id));
  const [stoppedSession] = await db.select().from(schema.agentSessions).where(eq(schema.agentSessions.code, started.data.session_code));
  const [revokedLease] = await db.select().from(schema.runLeases).where(eq(schema.runLeases.run_id, run.id));
  assert.equal(retainedTask.execution_epoch, task.execution_epoch + 1);
  assert.equal(stoppedSession.status, 'cancelled');
  assert.equal(stoppedSession.last_output, 'Retained output');
  assert.ok(revokedLease.revoked_at);
  const audit = await db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.entity_type, 'task'),
    eq(schema.auditEvents.entity_id, task.id), eq(schema.auditEvents.to_state, 'cancelled')));
  assert.equal(audit.length, 1);
  assert.equal(audit[0].principal_id, owner.id);
});

test('HTTP MCP review requires every acceptance criterion before the manager can close the task', async t => {
  const f = await fixture(t);
  const ids = Array.from({ length: 101 }, (_, index) => index === 0 ? 'AC,1' : index === 1 ? 'x'.repeat(101) : 'AC-' + (index + 1));
  const { manager, builder, active } = await claimFixtureTask(f, ids.map(id => ({ id, text: 'Confirm check ' + id })));
  const { task_code, run_code } = active;
  const running = await builder.call('get_task', { task_code });
  const submitted = await builder.call('submit_task_evidence', {
    task_code, run_code, base_snapshot: running.base_snapshot,
    artifact: { kind: 'report', uri: 'https://executor.example.test/approval-fixture/report', content_hash: 'a'.repeat(64) },
    evidence: { result: 'pass', acceptance_refs: ids, summary: 'Builder checked all criteria' },
  });
  assert.equal(submitted.status, 'submitted');
  const { delivery } = await manager.call('get_task_workflow', { task_code });
  assert.equal(delivery.can_start_review, true);
  assert.equal(delivery.submission_author_code, f.member.code);
  assert.ok(delivery.submission_code);
  const start = { task_code, base_snapshot: delivery.base_snapshot };
  await builder.rejects('start_task_review', start, 'task_review_self');
  const started = await manager.call('start_task_review', start);
  const inReview = await manager.call('get_task_workflow', { task_code });
  assert.equal(inReview.delivery.can_finish_review, true);
  assert.equal(inReview.delivery.reviewer_code, f.owner.code);
  const review = { task_code, base_snapshot: started.base_snapshot, submission_code: delivery.submission_code,
    result: 'pass', acceptance_refs: ids, summary: 'Independent reviewer confirmed the report and regression result' };
  await manager.rejects('finish_task_review', { ...review, base_snapshot: start.base_snapshot }, 'base_snapshot_mismatch');
  await manager.rejects('finish_task_review', { ...review, submission_code: '0'.repeat(20) }, 'task_review_submission_changed');
  await manager.rejects('finish_task_review', { ...review, acceptance_refs: [ids[0]] }, 'acceptance_coverage_incomplete');
  await manager.rejects('finish_task_review', { ...review, acceptance_refs: [ids[0], ids[0]] }, 'acceptance_coverage_incomplete');
  const incomplete = await manager.call('get_task', { task_code });
  assert.equal(incomplete.status, 'submitted');
  assert.equal(incomplete.base_snapshot, started.base_snapshot);
  assert.equal(incomplete.evidences.filter(row => row.type === 'verifier_review').length, 0);
  await manager.rejects('close_task', { task_code, base_snapshot: started.base_snapshot }, 'close_not_verified');

  const verified = await manager.call('finish_task_review', review);
  assert.equal(verified.status, 'verified');
  const closed = await manager.call('close_task', { task_code, base_snapshot: verified.base_snapshot });
  assert.equal(closed.status, 'closed');
  const complete = await manager.call('get_task', { task_code });
  assert.equal(complete.status, 'closed');
  const independent = complete.evidences.filter(row => row.type === 'verifier_review');
  assert.equal(independent.length, 1);
  assert.equal(independent[0].result, 'pass');
  assert.deepEqual(independent[0].acceptance_refs, ids);
});

// Hold the competing lock outside the application pool, including when the API has just one connection.
const pendingDraft = f => ({ feature_code: f.feature.code, title: 'Check delivery', idempotency_key: 'draft-42',
  acceptance: [{ id: 'AC-1', text: 'Check delivery' }] });
const testEvidence = (task_code, case_code) => ({ task_code, title: 'Report', environment: 'CI', tested_version: '3',
  results: [{ case_code, case_revision: 1, result: 'pass', actual_result: 'Checked response' }] });

async function revokedWrite(f, writer, name, args) {
  const state = () => Promise.all([schema.tasks, schema.runs, schema.artifacts, schema.evidences, schema.features,
    schema.commandReceipts, schema.testExecutions, schema.auditEvents].map(table => f.db.select().from(table).orderBy(table.id)));
  const before = await state();
  const wait = name === 'create_task_draft'
    ? client => client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`task.create:${f.owner.id}:${args.idempotency_key}`])
    : client => client.query('SELECT id FROM tasks WHERE code = $1 FOR UPDATE', [args.task_code]);
  const result = await racingDelivery(wait, () => writer.invoke(name, args),
    client => client.query('UPDATE remote_mcp_grants SET revoked_at = now() WHERE code = $1', [writer.connection.code]));
  assert.equal(result.structuredContent.error?.code, 'connector_task_write_forbidden', name);
  assert.deepEqual(await state(), before);
}

test('Web, CLI and HTTP MCP share one task draft receipt across concurrent creates and equivalent requirement shapes', async t => {
  const f = await fixture(t);
  const { headers } = await f.grant(f.owner);
  const writer = await taskWriter(f, f.owner);
  const cli = await createAuthUseCases(f.db).loginWithPassword(f.owner.account, password, 'Task creation CLI');
  assert.equal(cli.ok, true);
  const cliHeaders = { authorization: 'Bearer ' + cli.data.device_token };
  const [a, b] = await f.db.insert(schema.requirements).values(['Order', 'Export'].map(title => ({
    title, feature_id: f.feature.id, owner_principal_id: f.owner.id,
  }))).returning();
  const command = { ...pendingDraft(f), source: 'requirement', requirement_code: a.code };
  const post = (fields, requestHeaders = headers) => f.app.inject({ method: 'POST', url: '/tasks', headers: requestHeaders,
    payload: { ...command, title: ' Check delivery ', profile: 'builder', requirement_codes: [a.code], ...fields } });
  const [web, retry, mcp] = await Promise.all([
    post({}), post({ requirement_code: undefined, depends_on_codes: [] }, cliHeaders), writer.call('create_task_draft', command),
  ]);
  assert.equal(web.statusCode, 200, web.body);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(web.json().data, { task_code: mcp.task_code, status: 'draft', base_snapshot: 0 });
  assert.deepEqual(retry.json(), web.json());
  const fromList = await writer.call('create_task_draft', { ...command,
    requirement_code: undefined, requirement_codes: [a.code], depends_on_codes: [] });
  assert.equal(fromList.task_code, mcp.task_code);
  for (const changed of [
    { title: 'Another task' }, { brief: 'Extra steps' }, { requirement_codes: [a.code, b.code] },
    { profile: 'planner' }, { source: 'ad-hoc' }, { acceptance: [{ id: 'AC-1', text: 'Changed' }] },
    { scope: { writable_paths: ['docs'] } }, { validation_seams: ['pnpm test'] }, { baseline_code: f.project.code },
    { depends_on_codes: [mcp.task_code] },
  ]) {
    const conflict = await post(changed);
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.equal(conflict.json().error.code, 'idempotency_conflict');
  }
  await writer.rejects('create_task_draft', { ...command, title: 'Another task' }, 'idempotency_conflict');
  assert.equal((await f.db.select().from(schema.tasks)).length, 1);
  const receipts = await f.db.select().from(schema.commandReceipts);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].principal_id, f.owner.id);
  assert.equal(receipts[0].device_id, null);
  assert.equal((await f.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.created'))).length, 1);

  const key = 'from-web';
  const first = await post({ idempotency_key: key, requirement_codes: [a.code, b.code] });
  assert.equal(first.statusCode, 200, first.body);
  const fromWeb = { ...command, idempotency_key: key, requirement_code: undefined, requirement_codes: [a.code, b.code] };
  assert.equal((await writer.call('create_task_draft', fromWeb)).task_code, first.json().data.task_code);
  await writer.rejects('create_task_draft', { ...fromWeb, requirement_codes: [b.code, a.code] }, 'idempotency_conflict');
  await revokedWrite(f, writer, 'create_task_draft', fromWeb);
});

test('HTTP replay of a Connector receipt preserves original hashes and checks current project access after the key lock', async t => {
  const f = await fixture(t);
  const { headers } = await f.grant(f.member);
  const writer = await taskWriter(f, f.member);
  const [requirement] = await f.db.insert(schema.requirements).values({
    feature_id: f.feature.id, title: 'Order', owner_principal_id: f.owner.id,
  }).returning();
  const args = { ...pendingDraft(f), requirement_code: requirement.code, depends_on_codes: [] };
  const saved = await writer.call('create_task_draft', args);
  // A pre-upgrade Connector hashed the original command including explicit empty dependencies.
  const original = { principalCode: f.member.code, featureCode: args.feature_code, title: args.title,
    source: 'ad-hoc', profile: 'builder', acceptance: args.acceptance, idempotencyKey: args.idempotency_key,
    requirementCode: requirement.code, dependsOnCodes: [] };
  const hash = createHash('sha256').update(canonicalContextJson(original)).digest('hex');
  await f.db.update(schema.commandReceipts).set({ request_hash: hash }).where(eq(schema.commandReceipts.key, args.idempotency_key));
  const post = async () => f.app.inject({ method: 'POST', url: '/tasks', headers,
    payload: { ...pendingDraft(f), profile: 'builder', source: 'ad-hoc', requirement_codes: [requirement.code] } });
  assert.equal((await post()).json().data?.task_code, saved.task_code);
  assert.deepEqual(await writer.call('create_task_draft', args), saved);
  const refused = await racingDelivery(
    client => client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`task.create:${f.member.id}:${args.idempotency_key}`]),
    post, client => client.query("UPDATE members SET role = 'viewer' WHERE project_id = $1 AND principal_id = $2", [f.project.id, f.member.id]));
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal((await post()).statusCode, 403);
  const [receipt] = await f.db.select().from(schema.commandReceipts);
  assert.equal(receipt.request_hash, hash);
  assert.equal((await f.db.select().from(schema.tasks)).length, 1);
});

test('HTTP and MCP deny a receipt for a task that has left the requested project', async t => {
  const f = await fixture(t);
  const writer = await taskWriter(f, f.member);
  const { headers } = await f.grant(f.member);
  const command = pendingDraft(f);
  const saved = await writer.call('create_task_draft', command);
  await f.db.update(schema.tasks).set({ feature_id: f.otherFeature.id }).where(eq(schema.tasks.code, saved.task_code));
  const response = await f.app.inject({ method: 'POST', url: '/tasks', headers,
    payload: { ...command, profile: 'builder', source: 'ad-hoc' } });
  assert.equal(response.statusCode, 403, response.body);
  assert.ok(!response.body.includes(saved.task_code));
  await writer.rejects('create_task_draft', command, 'project_forbidden');
  assert.equal((await f.db.select().from(schema.tasks)).length, 1);
});

test('HTTP task creation checks the target feature after waiting on the idempotency key', async t => {
  const f = await fixture(t);
  const { headers } = await f.grant(f.member);
  const command = { ...pendingDraft(f), profile: 'builder', source: 'ad-hoc' };
  const response = await racingDelivery(
    client => client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`task.create:${f.member.id}:${command.idempotency_key}`]),
    async () => f.app.inject({ method: 'POST', url: '/tasks', headers, payload: command }),
    client => client.query('UPDATE features SET project_id = $1 WHERE id = $2', [f.other.id, f.feature.id]));
  assert.equal(response.statusCode, 403, response.body);
  assert.equal((await f.db.select().from(schema.tasks)).length, 0);
  assert.equal((await f.db.select().from(schema.commandReceipts)).length, 0);
});

test('HTTP task receipts retain baseline selection and require current management access for an ad-hoc baseline', async t => {
  const f = await fixture(t);
  const { headers } = await f.grant(f.member);
  const role = value => f.db.update(schema.members).set({ role: value }).where(and(
    eq(schema.members.project_id, f.project.id), eq(schema.members.principal_id, f.member.id)));
  const [requirement] = await f.db.insert(schema.requirements).values({
    feature_id: f.feature.id, title: 'Order', owner_principal_id: f.owner.id, state: 'confirmed', current_revision: 1,
  }).returning();
  await f.db.insert(schema.requirementRevisions).values({
    requirement_id: requirement.id, revision: 1, acceptance_criteria: '[]', created_at: 't0',
  });
  const baseline = await createRequirementBaselineUseCases(f.db).create({
    principalCode: f.owner.code, projectCode: f.project.code, name: 'Order', scope: 'Photos', reason: 'Ready',
    requirements: [{ requirement_code: requirement.code, revision: 1 }],
  });
  assert.equal(baseline.ok, true);
  const post = baseline_code => f.app.inject({ method: 'POST', url: '/tasks', headers,
    payload: { ...pendingDraft(f), profile: 'builder', source: 'ad-hoc', requirement_code: requirement.code, baseline_code } });
  await role('admin');
  const first = await post(baseline.data.baseline_code);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual((await post(baseline.data.baseline_code)).json(), first.json());
  assert.equal((await post()).json().error.code, 'idempotency_conflict');
  await role('member');
  assert.equal((await post(baseline.data.baseline_code)).json().error.code, 'baseline_forbidden');
  assert.equal((await f.db.select().from(schema.tasks)).length, 1);
});

test('HTTP MCP task lock rechecks draft creation and receipt replay without changing the original hash', async t => {
  const f = await fixture(t);
  const args = pendingDraft(f);
  const first = await taskWriter(f, f.owner);
  await revokedWrite(f, first, 'create_task_draft', args);
  const second = await taskWriter(f, f.owner);
  const saved = await second.call('create_task_draft', args);
  const third = await taskWriter(f, f.owner);
  assert.deepEqual(await third.call('create_task_draft', args), saved);
  await revokedWrite(f, third, 'create_task_draft', args);
  const [receipt] = await f.db.select().from(schema.commandReceipts).where(eq(schema.commandReceipts.operation, 'task.create'));
  const original = { principalCode: f.owner.code, featureCode: args.feature_code, title: args.title,
    source: 'ad-hoc', profile: 'builder', acceptance: args.acceptance, idempotencyKey: args.idempotency_key };
  assert.equal(receipt.request_hash, createHash('sha256').update(canonicalContextJson(original)).digest('hex'));
  assert.equal(JSON.parse(receipt.result).task_code, saved.task_code);
  assert.ok(!receipt.result.includes(second.connection.code));
  assert.equal((await f.db.select().from(schema.tasks)).length, 1);
});

for (const name of ['assign_task', 'claim_task', 'submit_task_evidence', 'cancel_task', 'record_test_execution']) {
  test(`HTTP MCP task lock rechecks ${name} after a queued credential is revoked`, async t => {
    const f = await fixture(t);
    const manager = await taskWriter(f, f.owner);
    const { task_code, base_snapshot } = await manager.call('create_task_draft', pendingDraft(f));
    const assignment = { task_code, base_snapshot, assignee_principal_code: f.member.code };
    if (name === 'assign_task') return revokedWrite(f, manager, name, assignment);
    if (name === 'cancel_task') {
      const args = { task_code, base_snapshot, reason: 'Moved to another task', idempotency_key: 'cancel-42' };
      await revokedWrite(f, manager, name, args);
      const next = await taskWriter(f, f.owner);
      await next.call(name, args);
      await revokedWrite(f, next, name, args);
      return;
    }
    if (name === 'record_test_execution') {
      const testCase = await createTestingUseCases(f.db).createCase({ projectCode: f.project.code, principalCode: f.owner.code,
        input: { title: 'Inspect delivery' } });
      return revokedWrite(f, manager, name, testEvidence(task_code, testCase.data.code));
    }
    const builder = await taskWriter(f, f.member);
    const assigned = await manager.call('assign_task', assignment);
    const claim = { task_code, base_snapshot: assigned.base_snapshot, workspace_url: 'https://example.test/work', git_base: 'a'.repeat(40) };
    if (name === 'claim_task') return revokedWrite(f, builder, name, claim);
    const { run_code } = await builder.call('claim_task', claim);
    const active = await builder.call('get_task', { task_code });
    const submission = { task_code, run_code, base_snapshot: active.base_snapshot,
      artifact: { kind: 'report', uri: 'https://example.test/log', content_hash: 'c'.repeat(40) },
      evidence: { result: 'pass', acceptance_refs: ['AC-1'], summary: 'Verified' } };
    await revokedWrite(f, builder, name, submission);
    const sibling = await taskWriter(f, f.member);
    await sibling.rejects(name, submission, 'connector_run_forbidden');
  });
}

test('HTTP MCP task lock rechecks closure before projecting a feature as delivered', async t => {
  const f = await submittedForLockTest(t);
  const { task_code, manager, delivery } = f;
  const verified = await manager.call('finish_task_review', { task_code, base_snapshot: (await f.start()).base_snapshot,
    submission_code: delivery.submission_code, result: 'pass', acceptance_refs: ['AC-1'], summary: 'Confirmed' });
  await revokedWrite(f, manager, 'close_task', { task_code, base_snapshot: verified.base_snapshot });
});

for (const [name, change] of [['get_task', 'moved to a second accessible project'], ['get_task', 'archived project'], ['list_tasks', 'archived project']]) {
  test(`HTTP MCP task detail snapshots enforce the active connector project after a concurrent change: ${change} (${name})`, async t => {
    const f = await fixture(t);
    const { task_code } = await (await taskWriter(f, f.owner)).call('create_task_draft', pendingDraft(f));
    const { token } = await f.grant(f.owner, { projectCode: f.project.code });
    const read = () => f.mcp(token, 'tools/call', { name, arguments: name === 'list_tasks' ? {} : { task_code } });
    const initial = (await read()).body.result.structuredContent;
    assert.equal(name === 'list_tasks' ? initial.data[0].task_code : initial.task_code, task_code);
    const transaction = f.db.transaction.bind(f.db);
    let changed = false;
    t.mock.method(f.db, 'transaction', async (...args) => {
      if (!changed && args[1]?.accessMode === 'read only') {
        changed = true;
        if (change === 'archived project') {
          await f.db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, f.project.id));
        } else {
          await f.db.update(schema.tasks).set({ title: 'Second project title', feature_id: f.otherFeature.id })
            .where(eq(schema.tasks.code, task_code));
        }
      }
      return transaction(...args);
    });
    const response = (await read()).body.result;
    assert.ok(changed);
    assert.equal(response.isError, true, JSON.stringify(response));
    assert.equal(response.structuredContent.error.code, name === 'list_tasks' ? 'project_forbidden' : 'connector_object_not_found');
    assert.doesNotMatch(JSON.stringify(response), /Second project title/);
  });
}

test('HTTP MCP task lock rejects a task that changed projects after the initial lookup', async t => {
  const f = await fixture(t);
  const manager = await taskWriter(f, f.owner);
  const { task_code, base_snapshot } = await manager.call('create_task_draft', pendingDraft(f));
  const response = await racingDelivery(
    client => client.query('UPDATE tasks SET feature_id = $1 WHERE code = $2', [f.otherFeature.id, task_code]),
    () => manager.invoke('assign_task', { task_code, base_snapshot, assignee_principal_code: f.owner.code }));
  assert.equal(response.isError, true);
  const [task] = await f.db.select().from(schema.tasks);
  assert.equal(task.base_snapshot, base_snapshot);
  assert.equal(task.status, 'draft');
});

test('HTTP MCP task lock returns the committed test receipt even if membership ends before the response', async t => {
  const f = await fixture(t);
  const writer = await taskWriter(f, f.member);
  const { task_code } = await writer.call('create_task_draft', pendingDraft(f));
  const testCase = await createTestingUseCases(f.db).createCase({ projectCode: f.project.code, principalCode: f.owner.code,
    input: { title: 'Inspect delivery' } });
  const transaction = f.db.transaction.bind(f.db);
  const afterCommit = t.mock.method(f.db, 'transaction', async (...args) => {
    const committed = await transaction(...args);
    if ((await f.db.select().from(schema.testExecutions)).length) {
      await f.db.delete(schema.members).where(eq(schema.members.principal_id, f.member.id));
    }
    return committed;
  });
  const payload = testEvidence(task_code, testCase.data.code);
  const receipt = await writer.call('record_test_execution', payload).finally(() => afterCommit.mock.restore());
  assert.equal(receipt.task_code, task_code);
  assert.equal(receipt.counts.pass, 1);
  await writer.rejects('record_test_execution', payload, 'project_forbidden');
  assert.deepEqual((await f.db.select().from(schema.testExecutions)).map(row => row.code), [receipt.code]);
});

async function submittedForLockTest(t) {
  const f = await fixture(t);
  const { db, mcp, project } = f;
  const { manager, builder, active } = await claimFixtureTask(f, [{ id: 'AC-1', text: 'Check the log' }]);
  const { task_code, run_code } = active;
  const { base_snapshot } = await builder.call('get_task', { task_code });
  await builder.call('submit_task_evidence', { task_code, run_code, base_snapshot,
    artifact: { kind: 'report', uri: 'https://example.test/log', content_hash: 'a'.repeat(64) },
    evidence: { result: 'pass', acceptance_refs: ['AC-1'], summary: 'Log verified' } });
  const { delivery } = await manager.call('get_task_workflow', { task_code });
  const start = () => manager.call('start_task_review', { task_code, base_snapshot: delivery.base_snapshot });
  const call = (token, name, args) => mcp(token, 'tools/call', { name, arguments: { projectCode: project.code, task_code, ...args } });
  const state = async () => ({
    task: await db.select().from(schema.tasks), runs: await db.select().from(schema.runs).orderBy(schema.runs.id),
    reviews: await db.select().from(schema.taskWebReviews), evidence: await db.select().from(schema.evidences).orderBy(schema.evidences.id),
  });
  const lockTask = client => client.query('SELECT id FROM tasks WHERE code = $1 FOR UPDATE', [task_code]);
  const refuses = async (invoke, { lock = lockTask, revoke, code = 'connector_task_write_forbidden' }) => {
    const before = await state();
    const response = await racingDelivery(lock, invoke, revoke);
    assert.equal(response.status, 200);
    assert.equal(response.body.result.isError, true, 'lost authorization must reject the write');
    assert.equal(response.body.result.structuredContent.error.code, code);
    assert.deepEqual(await state(), before);
  };
  return { ...f, task_code, delivery, start, manager, call, refuses };
}

for (const loss of ['reviewer disabled', 'connection revoked']) {
  test(`HTTP MCP assignment preserves an active review when waiting for a lock: ${loss}`, async t => {
    const { db, project, owner, task_code, delivery, grant, manager, call, start, refuses } = await submittedForLockTest(t);
    const created_at = new Date().toISOString();
    const candidate = await insertUser(db, { account: 'new.reviewer', display_name: 'Reviewer', password_hash: owner.password_hash, created_at });
    await insertProjectMember(db, { project_id: project.id, principal_id: candidate.id, display_name: candidate.display_name, role: 'member', created_at });
    const { token, connection } = await grant(owner, { allowTaskWrite: true });
    if (loss === 'reviewer disabled') {
      const claimed = await createTaskService(db).claimTask({ taskCode: task_code, principalCode: owner.code, profile: 'verifier',
        baseSnapshot: delivery.base_snapshot, workspacePath: '/test/verify', gitBase: 'a'.repeat(40),
        runCode: '33333333333333333333', workspaceCode: '44444444444444444444' });
      assert.equal(claimed.ok, true, JSON.stringify(claimed));
    } else await start();
    const current = await manager.call('get_task_workflow', { task_code });
    assert.equal(current.delivery.review_requires_confirmation, true);
    const replacement = { base_snapshot: current.base_snapshot, reviewer_principal_code: candidate.code,
      reason: 'Transfer the review', confirm_active: true };
    await refuses(() => call(token, 'assign_task_review', replacement), loss === 'reviewer disabled' ? {
      lock: client => client.query("UPDATE users SET status = 'disabled' WHERE id = $1", [candidate.id]),
      code: 'project_forbidden',
    } : {
      revoke: client => client.query('UPDATE remote_mcp_grants SET revoked_at = now() WHERE code = $1', [connection.code]),
    });
  });
}

test('HTTP MCP refuses pending evidence when an Agent loses its project share while waiting for a lock', async t => {
  const { db, project, owner, task_code, delivery, start, grant, manager, call, refuses } = await submittedForLockTest(t);
  const { submission_code } = delivery;
  const acceptance_refs = ['AC-1'];
  const pending = await manager.call('finish_task_review', { task_code, base_snapshot: (await start()).base_snapshot,
    submission_code, result: 'request_evidence', acceptance_refs, summary: 'Please supply the log' });
  const [agent] = await db.insert(schema.registeredAgents).values({
    principal_id: owner.id, handle: '@lead', handle_key: 'lead', display_name: 'Lead',
  }).returning();
  await db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: agent.id, created_by: owner.id });
  const { token } = await grant(owner, { projectCode: null, agentCode: agent.code, allowTaskWrite: true });
  await refuses(() => call(token, 'supplement_task_evidence', { base_snapshot: pending.base_snapshot,
    submission_code, acceptance_refs, summary: 'Checked QA-32' }), {
    revoke: client => client.query('UPDATE project_agent_bindings SET enabled = false WHERE project_id = $1 AND agent_id = $2',
      [project.id, agent.id]),
  });
});

test('HTTP MCP accepts a shared Agent but refuses its derived session if the parent was revoked while waiting for a lock', async t => {
  const { db, project, owner, app, delivery, call, refuses } = await submittedForLockTest(t);
  const deviceToken = 'review-fixture';
  const credential_hash = createHash('sha256').update(deviceToken).digest('hex');
  await db.insert(schema.devices).values({ principal_id: owner.id, device_name: 'CLI', credential_hash, created_at: new Date().toISOString() });
  const local = async (method, url, payload) => {
    const response = await app.inject({ method, url, headers: { authorization: 'Bearer ' + deviceToken }, payload });
    assert.ok(response.statusCode === 200 || response.statusCode === 201, response.statusCode);
    return response.json().data;
  };
  const { agent, inbound_token } = await local('POST', '/agents', { handle: 'review', display_name: 'Reviewer' });
  await local('PUT', `/projects/${project.code}/agents/${agent.agent_code}/binding`, { enabled: true });
  const { session_token } = await local('POST', '/agents/sessions/derive', { handle: 'review' });
  const assigned = (await call(inbound_token, 'assign_task_review', {
    base_snapshot: delivery.base_snapshot, reviewer_principal_code: owner.code,
  })).body.result;
  assert.equal(assigned.isError, false);
  const started = (await call(session_token, 'start_task_review', { base_snapshot: assigned.structuredContent.base_snapshot })).body.result;
  assert.equal(started.isError, false);
  await refuses(() => call(session_token, 'finish_task_review', { base_snapshot: started.structuredContent.base_snapshot,
    submission_code: delivery.submission_code, result: 'pass', acceptance_refs: ['AC-1'], summary: 'Confirmed' }), {
    revoke: client => client.query('UPDATE device_sessions SET revoked_at = $1 WHERE token_hash = $2',
      [new Date().toISOString(), credential_hash]),
  });
});

test('HTTP MCP review assignment is manager-only and preserves the evidence request when handing off review', async t => {
  const f = await fixture(t);
  const { db, project, owner, member, mcp, grant } = f;
  const { manager, builder, active, connect } = await claimFixtureTask(f, [{ id: 'AC-1', text: 'Verify report' }]);
  const created_at = new Date().toISOString();
  const reviewer = await insertUser(db, { account: 'connector.reviewer', display_name: 'Independent reviewer',
    password_hash: owner.password_hash, created_at });
  await insertProjectMember(db, { project_id: project.id, principal_id: reviewer.id,
    display_name: reviewer.display_name, role: 'admin', created_at });
  const nextReviewer = await connect(reviewer);
  const { task_code, run_code } = active;
  const running = await builder.call('get_task', { task_code });
  const refs = ['AC-1'];
  await builder.call('submit_task_evidence', { task_code, run_code, base_snapshot: running.base_snapshot,
    artifact: { kind: 'report', uri: 'https://example.test/reports/23', content_hash: 'b'.repeat(64) },
    evidence: { result: 'pass', acceptance_refs: refs, summary: 'Report checked' } });
  const { delivery } = await manager.call('get_task_workflow', { task_code });
  const name = 'assign_task_review';
  const discover = client => client.call('search_tools', { query: name, access: 'write', includeSchema: true });
  const assignment = { task_code, base_snapshot: delivery.base_snapshot, reviewer_principal_code: owner.code };
  const found = await discover(manager);
  assert.deepEqual(found.tools.map(tool => tool.name), [name]);
  assert.equal(found.tools[0].readOnly, false);
  assert.deepEqual(found.tools[0].inputSchema.required.sort(), [...Object.keys(assignment), 'projectCode'].sort());
  assert.equal((await discover(nextReviewer)).tools.length, 1);
  await db.update(schema.members).set({ role: 'member' }).where(and(eq(schema.members.project_id, project.id),
    eq(schema.members.principal_id, reviewer.id)));
  assert.deepEqual((await discover(nextReviewer)).tools, []);
  await nextReviewer.rejects(name, assignment, 'task_review_manage_forbidden');
  const reader = await grant(owner, { allowTaskWrite: false });
  assert.ok(!(await mcp(reader.token, 'tools/list', {})).body.result.tools.some(tool => tool.name === name));
  assert.equal((await mcp(reader.token, 'tools/call', { name, arguments: assignment })).body.error?.code, -32602);
  await manager.rejects(name, { ...assignment, projectCode: f.other.code }, 'connector_object_not_found');
  await manager.rejects(name, { ...assignment, reviewer_principal_code: member.code }, 'task_review_self');
  const assigned = await manager.call(name, assignment);
  const started = await manager.call('start_task_review', { task_code, base_snapshot: assigned.base_snapshot });
  const replacement = { task_code, reviewer_principal_code: reviewer.code, reason: 'Reviewer on leave' };
  await manager.rejects(name, { ...replacement, base_snapshot: started.base_snapshot }, 'task_review_replacement_confirmation_required');
  const summary = 'Please attach the QA-42 regression log';
  const request = await manager.call('finish_task_review', { task_code, base_snapshot: started.base_snapshot,
    submission_code: delivery.submission_code, result: 'request_evidence', acceptance_refs: refs, summary });
  await manager.rejects(name, { ...replacement, base_snapshot: started.base_snapshot, confirm_active: true }, 'base_snapshot_mismatch');
  const changed = await manager.call(name, { ...replacement, base_snapshot: request.base_snapshot });
  assert.equal(changed.status, 'submitted');
  const waiting = (await builder.call('get_task_workflow', { task_code })).delivery;
  assert.equal(waiting.reviewer_code, reviewer.code);
  assert.equal(waiting.review_status, 'needs_evidence');
  assert.equal(waiting.review_reason, summary);
  assert.equal(waiting.can_record_delivery, true);
  await nextReviewer.rejects('start_task_review', { task_code, base_snapshot: changed.base_snapshot }, 'task_review_state_invalid');
  const added = await builder.call('supplement_task_evidence', { task_code, base_snapshot: changed.base_snapshot,
    submission_code: delivery.submission_code, acceptance_refs: refs, summary: 'QA-42 confirms report' });
  await manager.rejects('start_task_review', { task_code, base_snapshot: added.base_snapshot }, 'task_review_assigned');
  const restarted = await nextReviewer.call('start_task_review', { task_code, base_snapshot: added.base_snapshot });
  const verified = await nextReviewer.call('finish_task_review', { task_code, base_snapshot: restarted.base_snapshot,
    submission_code: delivery.submission_code, acceptance_refs: refs, result: 'pass', summary: 'Confirmed QA-42' });
  assert.equal(verified.status, 'verified');
  const events = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.web_review_assigned'));
  assert.equal(events.length, 2);
  const handoff = events.find(event => event.base_snapshot === request.base_snapshot);
  assert.equal(handoff.principal_id, owner.id);
  const audit = JSON.parse(handoff.payload);
  assert.equal(audit.source, 'mcp');
  assert.equal(audit.reason, replacement.reason);
  assert.equal(audit.reviewer_code, reviewer.code);
});

test('HTTP MCP supplemental evidence respects live task scopes and resumes the pinned independent review', async t => {
  const f = await fixture(t);
  const { db, grant, member, project, mcp } = f;
  const { manager, builder, active } = await claimFixtureTask(f, [{ id: 'AC-1', text: 'Check the regression log' }]);
  const { task_code, run_code } = active;
  const { base_snapshot } = await builder.call('get_task', { task_code });
  const artifact = { kind: 'commit', uri: 'https://example.test/commit/' + 'f'.repeat(40), content_hash: 'f'.repeat(40) };
  await builder.call('submit_task_evidence', { task_code, run_code, base_snapshot, artifact,
    evidence: { result: 'pass', acceptance_refs: ['AC-1'], summary: 'Regression test passed' } });
  const { delivery } = await manager.call('get_task_workflow', { task_code });
  const started = await manager.call('start_task_review', { task_code, base_snapshot: delivery.base_snapshot });
  const request = await manager.call('finish_task_review', { task_code, base_snapshot: started.base_snapshot,
    submission_code: delivery.submission_code, result: 'request_evidence', acceptance_refs: ['AC-1'], summary: 'Please supply the log' });
  const waiting = (await builder.call('get_task_workflow', { task_code })).delivery;
  assert.equal(waiting.review_status, 'needs_evidence');
  assert.equal(waiting.can_record_delivery, true);
  const name = 'supplement_task_evidence';
  const args = { task_code, base_snapshot: request.base_snapshot, submission_code: waiting.submission_code,
    acceptance_refs: ['AC-1'], summary: 'Regression log QA-42 confirms the original revision passed' };
  const found = await builder.call('search_tools', { query: name, access: 'write', includeSchema: true });
  assert.deepEqual(found.tools.map(tool => tool.name), [name]);
  assert.equal(found.tools[0].readOnly, false);
  assert.deepEqual(found.tools[0].inputSchema.required.sort(), [...Object.keys(args), 'projectCode'].sort());
  assert.equal(found.tools[0].inputSchema.additionalProperties, false);
  assert.deepEqual((await builder.call('search_tools', { query: name, access: 'read' })).tools, []);
  const reader = await grant(member, { allowTaskWrite: false });
  const readable = (await mcp(reader.token, 'tools/list', {})).body.result.tools;
  assert.ok(!readable.some(tool => tool.name === name));
  const denied = await mcp(reader.token, 'tools/call', { name, arguments: args });
  assert.equal(denied.body.error?.code, -32602);
  await manager.rejects(name, { ...args, projectCode: f.other.code }, 'connector_object_not_found');
  await builder.rejects(name, { ...args, base_snapshot: started.base_snapshot }, 'base_snapshot_mismatch');
  await builder.rejects(name, { ...args, submission_code: '0'.repeat(20) }, 'task_review_submission_changed');
  await builder.rejects(name, { ...args, acceptance_refs: ['invalid'] }, 'acceptance_refs_unknown');
  const membership = and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, member.id));
  await db.update(schema.members).set({ role: 'viewer' }).where(membership);
  assert.deepEqual((await builder.call('search_tools', { query: name })).tools, []);
  await builder.rejects(name, args, 'project_forbidden');
  await db.update(schema.members).set({ role: 'member' }).where(membership);
  const added = await builder.call(name, args);
  assert.equal(added.status, 'submitted');
  assert.equal(added.base_snapshot, request.base_snapshot + 1);
  assert.equal(added.projectCode, project.code);
  assert.equal(new URL(added.url).searchParams.get('task'), task_code);
  await builder.rejects(name, args, 'base_snapshot_mismatch');
  await builder.rejects(name, { ...args, base_snapshot: added.base_snapshot }, 'task_delivery_state_invalid');
  const resumed = (await manager.call('get_task_workflow', { task_code })).delivery;
  assert.equal(resumed.reviewer_code, f.owner.code);
  assert.equal(resumed.can_start_review, true);
  assert.equal(resumed.submission_code, delivery.submission_code);
  assert.equal(resumed.submission_uri, artifact.uri);
  assert.equal(resumed.submission_author_code, member.code);
  const current = await manager.call('get_task', { task_code });
  assert.equal(current.artifacts.length, 1);
  const supplements = current.evidences.filter(item => item.summary === args.summary);
  assert.equal(supplements.length, 1);
  const events = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.web_evidence_supplemented'));
  assert.equal(events.length, 1);
  assert.equal(events[0].principal_id, member.id);
  const audit = JSON.parse(events[0].payload);
  assert.equal(audit.source, 'mcp');
  assert.equal(audit.artifact_code, delivery.submission_code);
  assert.equal(audit.evidence_code, supplements[0].evidence_code);
  const restarted = await manager.call('start_task_review', { task_code, base_snapshot: added.base_snapshot });
  const verified = await manager.call('finish_task_review', { ...args, base_snapshot: restarted.base_snapshot,
    result: 'pass', summary: 'Independent review confirmed QA-42 and the original revision' });
  assert.equal(verified.status, 'verified');
});

test('only exposes a configured same-origin HTTPS resource outside local development', () => {
  assert.equal(configuredRemoteMcpUrl({}), undefined);
  assert.equal(configuredRemoteMcpUrl({ TSP_REMOTE_MCP_URL: resource }), resource);
  assert.throws(() => configuredRemoteMcpUrl({ NODE_ENV: 'production', TSP_REMOTE_MCP_URL: resource }));
  assert.throws(() => configuredRemoteMcpUrl({ TSP_REMOTE_MCP_URL: 'https://workspace.example.com/api/mcp?key=secret' }));
  assert.throws(() => configuredRemoteMcpUrl({ TSP_REMOTE_MCP_URL: 'https://other.example.com/api/mcp', TSP_WEB_ORIGIN: 'https://workspace.example.com' }));
});

test('remote MCP advertises OAuth, returns project tool context and enforces revocation on a live HTTP connection', async t => {
  const { app, member, project, grant, mcp } = await fixture(t);
  const anonymous = await mcp(null, 'tools/list', {});
  assert.equal(anonymous.status, 401);
  const metadataUri = /resource_metadata="([^"]+)"/.exec(anonymous.headers.get('www-authenticate'))?.[1];
  assert.ok(metadataUri);
  assert.equal(new URL(metadataUri).origin, origin);
  const metadata = await app.inject({ url: new URL(metadataUri).pathname.replace(/^\/api\//, '/') });
  assert.equal(metadata.statusCode, 200);
  assert.equal(metadata.json().resource, resource);

  const { connection, headers, token } = await grant(member);
  const config = await app.inject({ url: '/platform/client-config', headers });
  assert.equal(config.json().data.remote_mcp_url, resource);
  assert.equal(config.headers['cache-control'], 'no-store');
  assert.deepEqual(config.json().data.remote_mcp_release, remoteMcpRelease());
  const init = await mcp(token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Connector test host', version: '1' } });
  assert.equal(init.status, 200, JSON.stringify(init.body));
  assert.equal(init.body.result.protocolVersion, '2025-11-25');
  assert.equal(init.body.result.serverInfo.version, serviceVersion);
  assert.equal(init.body.result.capabilities.tools.listChanged, false);
  assert.match(init.body.result.instructions, /search_tools/);
  assert.match(init.body.result.instructions, /read_connector_skill/);
  const catalog = await mcp(token, 'tools/call', { name: 'search_tools', arguments: {} });
  assert.equal(catalog.body.result.isError, false, JSON.stringify(catalog.body));
  assert.ok(catalog.body.result.structuredContent.modules.some(module => module.module === 'memory' && module.description));
  const context = await mcp(token, 'tools/call', { name: 'get_connection_context', arguments: {} });
  assert.equal(context.body.result.isError, false, JSON.stringify(context.body));
  assert.ok(JSON.stringify(context.body.result.structuredContent).includes(project.code));
  const release = context.body.result.structuredContent.connector;
  assert.equal(release.serviceVersion, serviceVersion);
  assert.match(release.toolsetRevision, /^[0-9a-f]{64}$/);
  assert.equal(release.toolsetChanged, null);
  const connectionList = await app.inject({ url: connectionPath, headers });
  assert.equal(connectionList.json().data.find(item => item.code === connection.code).toolsetRevision, release.toolsetRevision);

  const modern = await mcp(token, 'tools/list', { _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
  } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' });
  assert.equal(modern.status, 200, JSON.stringify(modern.body));
  assert.ok(modern.body.result.tools.some(tool => tool.name === 'get_connection_context'));

  assert.equal((await mcp(token, 'tools/list', {}, { origin: 'https://unapproved.example' })).status, 403);
  assert.equal((await app.inject({ url: '/auth/whoami', headers: { authorization: `Bearer ${token}` } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'DELETE', url: `${connectionPath}/${connection.code}`, headers })).statusCode, 200);
  assert.equal((await mcp(token, 'tools/list', {})).status, 401);
});

test('remote MCP preserves project boundaries, task idempotency and current project write permissions', async t => {
  const { app, db, member, project, feature, otherFeature, grant, mcp } = await fixture(t);
  const { connection, headers, token } = await grant(member, { allowTaskWrite: true });
  const call = (name, args) => mcp(token, 'tools/call', { name, arguments: args });
  const before = (await call('get_connection_context', {})).body.result.structuredContent.connector;
  const previous = { knownToolsetRevision: before.toolsetRevision };
  assert.equal((await call('get_connection_context', previous)).body.result.structuredContent.connector.toolsetChanged, false);
  const initial = await mcp(token, 'tools/list', {});
  const names = initial.body.result.tools.map(tool => tool.name);
  assert.ok(names.includes('create_task_draft'));
  assert.ok(!names.some(name => /(?:capture|save_memory|update_memory|edit_memory)/u.test(name)));
  const create = { feature_code: feature.code, title: 'Verify the Connector workflow', idempotency_key: 'connector-test-draft-1',
    acceptance: [{ id: 'AC-1', text: 'A member can see the task.' }] };
  const first = (await call('create_task_draft', create)).body.result;
  assert.equal(first.isError, false, JSON.stringify(first));
  const again = (await call('create_task_draft', create)).body.result;
  assert.equal(again.isError, false, JSON.stringify(again));
  assert.equal((await db.select().from(schema.tasks).where(eq(schema.tasks.feature_id, feature.id))).length, 1);
  const foreign = (await call('create_task_draft', { ...create, feature_code: otherFeature.code, idempotency_key: 'connector-test-draft-2' })).body.result;
  assert.equal(foreign.isError, true);
  assert.equal((await db.select().from(schema.tasks).where(eq(schema.tasks.feature_id, otherFeature.id))).length, 0);
  await db.update(schema.members).set({ role: 'viewer' }).where(and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, member.id)));
  const current = await mcp(token, 'tools/list', {});
  assert.ok(!current.body.result.tools.some(tool => tool.name === 'create_task_draft'));
  const changed = (await call('get_connection_context', previous)).body.result.structuredContent;
  assert.equal(changed.connector.toolsetChanged, true);
  assert.notEqual(changed.connector.toolsetRevision, before.toolsetRevision);
  assert.match(changed.toolsetNextStep, /tools\/list/);
  const connectionList = await app.inject({ url: connectionPath, headers });
  assert.equal(connectionList.json().data.find(item => item.code === connection.code).toolsetRevision, changed.connector.toolsetRevision);
  const blocked = await call('create_task_draft', { ...create, idempotency_key: 'connector-test-draft-after-downgrade' });
  assert.ok(blocked.body.error || blocked.body.result.isError);
});

test('an account grant alternates between two projects and rechecks each project role on every call', async t => {
  const { db, owner, member, team, project, other, feature, otherFeature, grant, mcp } = await fixture(t);
  const created_at = new Date().toISOString();
  const hidden = await insertProject(db, { name: 'Private project', team_id: team.id, member_policy: 'private', owner_principal_id: owner.id, created_by: owner.id, created_at });
  await insertProjectMember(db, { project_id: other.id, principal_id: member.id, display_name: member.display_name, role: 'member', created_at });
  const memory = createMemorySliceUseCases(db);
  const discussions = ['发布前核对验收证据', '发布前核对数据库兼容性'];
  for (const [index, selected] of [project, other].entries()) {
    const text = discussions[index];
    await memory.capture({ principalCode: owner.code, projectCode: selected.code, sessionId: 'fixture', eventId: `discussion-${index}`,
      sourceText: text, parts: [{ kind: 'discussion', text }] });
  }

  const { connection, token } = await grant(member, { projectCode: null, allowTaskWrite: true });
  assert.equal(connection.projectCode, null);
  const result = async (name, args) => (await mcp(token, 'tools/call', { name, arguments: args })).body;
  async function call(name, args) {
    const body = await result(name, args);
    assert.equal(body.result?.isError, false, JSON.stringify(body));
    return body.result.structuredContent;
  }
  const context = await call('get_connection_context', {});
  assert.equal(context.projectCode, null);
  const skill = await call('read_connector_skill', {});
  assert.equal(skill.name, 'team-synergy-connector');
  assert.match(skill.markdown, /^---\nname: team-synergy-connector\n/);
  const materialsReference = await call('read_connector_skill', { module: 'materials' });
  assert.equal(materialsReference.path, 'references/materials.md');
  assert.match(materialsReference.markdown, /^## `read_project_material`$/m);
  const available = await call('list_projects', {});
  assert.deepEqual(new Set(available.items.map(item => item.projectCode)), new Set([project.code, other.code]));
  assert.match(available.nextStep, /search_tools/);
  const absent = await result('list_tasks', {});
  assert.ok(absent.error || absent.result?.isError === true);
  const unauthorized = await result('list_tasks', { projectCode: hidden.code });
  assert.ok(unauthorized.error || unauthorized.result?.isError === true);

  const create = (projectCode, feature_code, index) => ({ projectCode, feature_code, title: `Draft ${index}`, idempotency_key: `multi-project-${index}`,
    acceptance: [{ id: 'AC-1', text: 'The task is created on its chosen project.' }] });
  const [first, second] = await Promise.all([
    call('create_task_draft', create(project.code, feature.code, 1)),
    call('create_task_draft', create(other.code, otherFeature.code, 2)),
  ]);
  assert.match(first.url, new RegExp(`/projects/${project.code}/board`));
  assert.match(second.url, new RegExp(`/projects/${other.code}/board`));
  assert.equal((await call('get_task', { projectCode: project.code, task_code: first.task_code })).title, 'Draft 1');
  assert.equal((await call('get_task', { projectCode: other.code, task_code: second.task_code })).title, 'Draft 2');
  const foreign = await result('get_task', { projectCode: other.code, task_code: first.task_code });
  assert.ok(foreign.error || foreign.result?.isError === true);

  for (const [index, selected] of [project, other].entries()) {
    const brief = await call('read_memory_brief', { projectCode: selected.code, scope: 'project' });
    assert.ok(brief.data.some(item => item.text === discussions[index]));
    assert.ok(!brief.data.some(item => item.text === discussions[1 - index]));
  }
  await db.update(schema.members).set({ role: 'viewer' }).where(and(eq(schema.members.project_id, other.id), eq(schema.members.principal_id, member.id)));
  const blocked = await result('create_task_draft', create(other.code, otherFeature.code, 3));
  assert.ok(blocked.error || blocked.result?.isError === true);
  const retained = await call('create_task_draft', create(project.code, feature.code, 4));
  assert.equal((await call('get_task', { projectCode: project.code, task_code: retained.task_code })).title, 'Draft 4');

  await db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, other.id));
  const current = await call('list_projects', {});
  assert.deepEqual(current.items.map(item => item.projectCode), [project.code]);
});

test('plugin discovery is read-only, host-filtered and shared by independent clients with the same account', async t => {
  const { app, db, owner, member, project, other, grant, mcp } = await fixture(t);
  const created_at = new Date().toISOString();
  const bytes = Buffer.from('never-return-plugin-binary');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const [artifact] = await db.insert(schema.agentPluginArtifacts).values({ filename: 'fixture.zip', sha256,
    size_bytes: bytes.length, bytes, created_at }).returning();

  async function seedPlugin(scope_type, name, hosts, ownership = {}, status = 'published') {
    const published = status === 'published';
    const [plugin] = await db.insert(schema.agentPlugins).values({ scope_type, kind: 'hosted', creator_principal_id: owner.id,
      current_revision: published ? 1 : null, created_at, updated_at: created_at, ...ownership }).returning();
    const [release] = await db.insert(schema.agentPluginVersions).values({ plugin_id: plugin.id, revision: 1, status,
      name: 'Connector plugin fixture ' + name, version: '1.0.0', description: 'Plugin summary', created_by: owner.id,
      created_at, updated_at: created_at, published_at: published ? created_at : null }).returning();
    await db.insert(schema.agentPluginTargets).values(hosts.map(host => ({ plugin_version_id: release.id, host,
      artifact_id: artifact.id, installation_instructions: 'install instructions stay in the browser', verified: true })));
    return { plugin, release };
  }

  const platform = await seedPlugin('platform', 'platform', ['codex', 'dsh']);
  await seedPlugin('platform', 'unpublished', ['codex'], {}, 'draft');
  const projectPlugin = await seedPlugin('project', 'project', ['claudecode'], { project_id: project.id });
  const [projectDraft] = await db.insert(schema.agentPluginVersions).values({ plugin_id: projectPlugin.plugin.id, revision: 2,
    base_revision: 1, status: 'draft', name: 'Unpublished revision', version: '2.0.0', created_by: owner.id,
    created_at, updated_at: created_at }).returning();
  await db.insert(schema.agentPluginTargets).values({ plugin_version_id: projectDraft.id, host: 'claudecode', artifact_id: artifact.id });
  await seedPlugin('project', 'other project', ['claudecode'], { project_id: other.id });
  const ownerPlugin = await seedPlugin('personal', 'other account', ['dsh'], { principal_id: owner.id });
  const [virtual] = await db.insert(schema.agentPlugins).values({ scope_type: 'personal', kind: 'virtual', principal_id: member.id,
    creator_principal_id: member.id, current_revision: 1, created_at, updated_at: created_at }).returning();
  await db.insert(schema.agentPluginVersions).values({ plugin_id: virtual.id, revision: 1, status: 'published',
    name: 'Generic external companion', version: '1.0.0', source_url: 'https://plugin.example/overview?marker=external-opaque-fixture',
    created_by: member.id, created_at, updated_at: created_at, published_at: created_at });
  await db.insert(schema.agentPluginSaves).values({ principal_id: member.id, plugin_id: platform.plugin.id,
    plugin_version_id: platform.release.id, created_at });
  await db.update(schema.users).set({ is_system_admin: true }).where(eq(schema.users.id, owner.id));

  const codex = await grant(member, { name: 'Codex plugin fixture', projectCode: null, allowPersonalPlugins: true });
  const dsh = await grant(member, { name: 'DSH plugin fixture', projectCode: null, allowPersonalPlugins: true });
  const ownerClient = await grant(owner, { projectCode: null, allowPersonalPlugins: true });
  const separatePermissions = await grant(member, { projectCode: null, allowPersonalMemory: true, allowWorkspaceWrite: true });
  const pinned = await grant(member, {});
  assert.notEqual(codex.connection.code, dsh.connection.code);
  assert.equal(codex.connection.allowPersonalPlugins, true);
  assert.equal(separatePermissions.connection.allowPersonalPlugins, false);

  const invoke = async (token, args) => (await mcp(token, 'tools/call', { name: 'list_agent_plugins', arguments: args })).body;
  async function discoverPage(token, args) {
    const body = await invoke(token, args);
    assert.equal(body.result?.isError, false, JSON.stringify(body));
    return body.result.structuredContent;
  }
  const discover = async (token, args) => (await discoverPage(token, args)).items;
  async function denied(token, args, code) {
    const body = await invoke(token, args);
    assert.equal(body.result?.isError, true, JSON.stringify(body));
    assert.equal(body.result.structuredContent.error.code, code);
  }

  const tools = (await mcp(codex.token, 'tools/list', {})).body.result.tools;
  assert.equal(tools.find(tool => tool.name === 'list_agent_plugins').annotations.readOnlyHint, true);
  assert.deepEqual((await discover(ownerClient.token, { scope: 'platform', host: 'codex', q: 'Connector plugin fixture' }))
    .map(item => item.code), [platform.plugin.code]);
  const [foundCodex] = await discover(codex.token, { scope: 'personal', host: 'codex', q: 'Connector plugin fixture' });
  const [foundDsh] = await discover(dsh.token, { scope: 'personal', host: 'dsh', q: 'Connector plugin fixture' });
  for (const [item, host] of [[foundCodex, 'codex'], [foundDsh, 'dsh']]) {
    assert.equal(item.code, platform.plugin.code);
    assert.equal(item.revision, 1);
    assert.equal(item.version, '1.0.0');
    assert.deepEqual(item.targets, [{ host, host_version: null, verified: true, filename: 'fixture.zip', sha256, size_bytes: bytes.length }]);
    const detail = new URL(item.url);
    assert.equal(detail.origin, origin);
    assert.equal(detail.pathname, '/agent/plugins');
    assert.deepEqual(Object.fromEntries(detail.searchParams), { plugin: item.code, view: 'my', revision: '1' });
    assert.doesNotMatch(JSON.stringify(item), /install instructions|never-return-plugin-binary|authorization|source_url/i);
    assert.ok(!JSON.stringify(item).includes(bytes.toString('base64')));
  }
  const [general] = await discover(dsh.token, { scope: 'personal', host: 'dsh', q: 'Generic external companion' });
  assert.equal(general.code, virtual.code);
  assert.equal(general.has_generic_source, true);
  assert.deepEqual(general.targets, []);
  assert.doesNotMatch(JSON.stringify(general), /plugin\.example|external-opaque-fixture/);
  const pageArgs = { scope: 'personal', host: 'dsh', limit: 1 };
  const firstPage = await discoverPage(dsh.token, pageArgs);
  assert.equal(firstPage.items.length, 1);
  assert.match(firstPage.nextCursor, /^[0-9A-HJKMNP-TV-Z]{20}$/);
  const lastPage = await discoverPage(dsh.token, { ...pageArgs, cursor: firstPage.nextCursor });
  assert.equal(lastPage.items.length, 1);
  assert.equal(lastPage.nextCursor, null);
  assert.deepEqual([...firstPage.items, ...lastPage.items].map(item => item.code).sort(), [platform.plugin.code, virtual.code].sort());
  const invalidCursor = await invoke(dsh.token, { ...pageArgs, cursor: 'invalid cursor' });
  assert.ok(invalidCursor.error || invalidCursor.result?.isError === true);
  assert.deepEqual((await discover(ownerClient.token, { scope: 'personal', host: 'dsh' })).map(item => item.code), [ownerPlugin.plugin.code]);
  await denied(separatePermissions.token, { scope: 'personal', host: 'dsh' }, 'connector_personal_plugins_forbidden');

  const [projectItem] = await discover(pinned.token, { scope: 'project', projectCode: project.code, host: 'claudecode' });
  assert.equal(projectItem.code, projectPlugin.plugin.code);
  assert.equal(new URL(projectItem.url).searchParams.get('project'), project.code);
  assert.equal((await discover(ownerClient.token, { scope: 'project', projectCode: project.code, host: 'claudecode' }))[0].revision, 1);
  assert.deepEqual(await discover(ownerClient.token, { scope: 'project', projectCode: project.code, host: 'dsh' }), []);
  await denied(pinned.token, { scope: 'project', projectCode: other.code }, 'connector_project_mismatch');
  await denied(pinned.token, { scope: 'platform' }, 'connector_project_mismatch');
  await denied(codex.token, { scope: 'project', projectCode: other.code }, 'project_forbidden');
  const missingProject = await invoke(codex.token, { scope: 'project' });
  assert.ok(missingProject.error || missingProject.result?.isError === true);

  const revoke = await app.inject({ method: 'DELETE', url: `${connectionPath}/${codex.connection.code}`, headers: codex.headers });
  assert.equal(revoke.statusCode, 200);
  assert.equal((await mcp(codex.token, 'tools/list', {})).status, 401);
  assert.deepEqual(await discover(dsh.token, { scope: 'personal', host: 'dsh', q: 'Connector plugin fixture' }), [foundDsh]);
  await db.delete(schema.members).where(and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, member.id)));
  await denied(dsh.token, { scope: 'project', projectCode: project.code }, 'project_forbidden');
});
