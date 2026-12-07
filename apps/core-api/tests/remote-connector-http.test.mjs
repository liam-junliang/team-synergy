import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { createAuthUseCases, createMemorySliceUseCases, createProjectDocumentUseCases, hashPassword } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { configuredRemoteMcpUrl } from '../dist/remote-mcp.js';
import { experienceWriteAuthorization, resolveRemoteMcpGrant } from '../dist/remote-mcp-authorization.js';
import { remoteMcpTools } from '../dist/remote-mcp-tools.js';
import { remoteMcpRelease, serviceVersion } from '../dist/remote-mcp-release.js';
import { buildServer } from '../dist/server.js';
import { closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb } from './test-db.mjs';

const origin = 'http://127.0.0.1:5173';
const resource = `${origin}/api/mcp`;
const connectionPath = '/account/mcp-connections';
const password = 'ConnectorFixturePassword123!';

async function fixture(t, { captureEnabled, requireTurn = false } = {}) {
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const old = process.env.TSP_REMOTE_MCP_URL;
  const oldCapture = process.env.TSP_MEMORY_ENABLED;
  const oldRequireTurn = process.env.TSP_MEMORY_REQUIRE_TURN;
  if (captureEnabled !== undefined) process.env.TSP_MEMORY_ENABLED = captureEnabled ? '1' : '0';
  process.env.TSP_MEMORY_REQUIRE_TURN = requireTurn ? '1' : '0';
  process.env.TSP_REMOTE_MCP_URL = resource;
  const savedOrigin = process.env.TSP_WEB_ORIGIN;
  process.env.TSP_WEB_ORIGIN = origin;
  t.after(() => {
    if (oldCapture === undefined) delete process.env.TSP_MEMORY_ENABLED; else process.env.TSP_MEMORY_ENABLED = oldCapture;
    if (oldRequireTurn === undefined) delete process.env.TSP_MEMORY_REQUIRE_TURN; else process.env.TSP_MEMORY_REQUIRE_TURN = oldRequireTurn;
    if (old === undefined) delete process.env.TSP_REMOTE_MCP_URL; else process.env.TSP_REMOTE_MCP_URL = old;
    if (savedOrigin === undefined) delete process.env.TSP_WEB_ORIGIN; else process.env.TSP_WEB_ORIGIN = savedOrigin;
  });
  const app = await buildServer({ db, logger: false });
  t.after(() => app.close());
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const timestamp = new Date().toISOString();
  const password_hash = await hashPassword(password);
  const owner = await insertUser(db, { account: 'connector.owner', display_name: 'Connector owner', password_hash, created_at: timestamp });
  const member = await insertUser(db, { account: 'connector.member', display_name: 'Connector member', password_hash, created_at: timestamp });
  const team = await insertTeam(db, { name: 'Connector team', owner_principal_id: owner.id, created_by: owner.id, created_at: timestamp });
  const project = await insertProject(db, { name: 'Connector project', team_id: team.id, owner_principal_id: owner.id, created_by: owner.id, created_at: timestamp });
  const other = await insertProject(db, { name: 'Another connector project', team_id: team.id, owner_principal_id: owner.id, created_by: owner.id, created_at: timestamp });
  const feature = await insertFeature(db, { project_id: project.id, title: 'Agent integration', status: 'active' });
  const otherFeature = await insertFeature(db, { project_id: other.id, title: 'Other project feature', status: 'active' });
  await insertProjectMember(db, { project_id: project.id, principal_id: member.id, display_name: member.display_name, role: 'member', created_at: timestamp });

  async function grant(actor, options) {
    const headers = { host: '127.0.0.1:5173', origin };
    const login = await app.inject({ method: 'POST', url: '/auth/web/login', headers,
      payload: { account: actor.account, password, device_name: 'Connector test browser' } });
    assert.equal(login.statusCode, 200);
    headers.cookie = login.headers['set-cookie'].map(value => value.split(';', 1)[0]).join('; ');
    headers['x-csrf-token'] = login.json().data.csrf_token;
    const issued = await app.inject({ method: 'POST', url: connectionPath, headers,
      payload: { name: 'HTTP test client', projectCode: project.code, ...options } });
    assert.equal(issued.statusCode, 201, issued.body);
    return { ...issued.json().data, headers };
  }

  async function mcp(token, method, params, headers = {}) {
    const res = await fetch(address + '/mcp', { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const raw = await res.text();
    const data = res.headers.get('content-type')?.includes('text/event-stream') ? raw.split(/\r?\n/).find(line => line.startsWith('data: '))?.slice(6) : raw;
    return { status: res.status, headers: res.headers, body: data ? JSON.parse(data) : undefined };
  }

  return { app, db, owner, member, team, project, other, feature, otherFeature, grant, mcp };
}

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

async function claimFixtureTask({ owner, member, project, feature, grant, mcp }, acceptance) {
  async function connect(actor) {
    const { token } = await grant(actor, { projectCode: null, allowTaskWrite: true });
    const invoke = async (name, args) => {
      const response = await mcp(token, 'tools/call', { name, arguments: { projectCode: project.code, ...args } });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.ok(response.body.result, JSON.stringify(response.body));
      return response.body.result;
    };
    return {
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
  const manager = await connect(owner);
  const builder = await connect(member);
  const created = await manager.call('create_task_draft', { feature_code: feature.code, title: 'Exercise task completion',
    idempotency_key: 'fixture-task', acceptance });
  const assigned = await manager.call('assign_task', { task_code: created.task_code,
    base_snapshot: created.base_snapshot, assignee_principal_code: member.code });
  const active = await builder.call('claim_task', { task_code: assigned.task_code, base_snapshot: assigned.base_snapshot,
    workspace_url: 'https://executor.example.test/approval-fixture', git_base: 'a'.repeat(40) });
  return { manager, builder, active };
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
  const ids = ['AC-1', 'AC-2'];
  const { manager, builder, active } = await claimFixtureTask(f, [
    { id: ids[0], text: 'Open the report' }, { id: ids[1], text: 'Confirm the regression did not recur' },
  ]);
  const { task_code, run_code } = active;
  const running = await builder.call('get_task', { task_code });
  const submitted = await builder.call('submit_task_evidence', {
    task_code, run_code, base_snapshot: running.base_snapshot,
    artifact: { kind: 'report', uri: 'https://executor.example.test/approval-fixture/report', content_hash: 'a'.repeat(64) },
    evidence: { result: 'pass', acceptance_refs: ids, summary: 'Builder checked both criteria' },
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
