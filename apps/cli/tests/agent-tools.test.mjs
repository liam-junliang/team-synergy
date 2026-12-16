import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentWorkspaceActions } from '@team-synergy/contracts';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const project = 'A'.repeat(20), source = 'B'.repeat(20), run = 'C'.repeat(20);
async function fixture(t) {
  const requests = [];
  let denied = false, oversized = false, override;
  let personal = { source, revisionSource: run, revision: 1, text: '先验证再提交', status: 'active', applicability: 'account', projectCode: project,
    provenance: {}, projection: { status: 'pending', operation: 'upsert', cleanupPending: true }, history: [{ text: '历史私密哨兵' }] };
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer member-device');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fixture.invalid'), body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    if (denied) { res.end(JSON.stringify({ ok: false, error: { code: 'project_forbidden', message: 'unavailable' } })); return; }
    if (url.pathname.startsWith('/memory/personal/')) {
      if (req.method !== 'GET') {
        if (body.expectedRevision !== personal.revision) { res.end(JSON.stringify({ ok: false, error: { code: 'memory_source_changed', message: 'stale' } })); return; }
        personal = { ...personal, revision: personal.revision + 1, text: body.text ?? personal.text, status: req.method === 'PATCH' ? 'active' : 'withdrawn' };
      }
      res.end(JSON.stringify({ ok: true, data: personal })); return;
    }
    const data = typeof override === 'function' ? override(body) : override ?? (oversized ? { body: 'x'.repeat(129000) } : {
      sourceCitation: source, current: true, state: 'documented', version: { revision: 2, revisionCode: source },
      body: url.pathname.endsWith('/read') ? '方案已确认，实际落实需看运行证据。' : undefined,
      ...(url.pathname.includes('/materials/') ? { input: body } : { query: Object.fromEntries(url.searchParams) }),
    });
    res.end(JSON.stringify({ ok: true, data }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const api = 'http://127.0.0.1:' + server.address().port;
  return { ...workspaceClient(t, api, project), requests, deny: () => denied = true, oversize: () => oversized = true,
    foreignPersonal: () => personal = { ...personal, applicability: 'project', projectCode: 'D'.repeat(20) },
    override: value => override = value };
}

function workspaceClient(t, api, projectCode) {
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-agent-tools-'));
  const cwd = path.join(root, 'workspace'), account = path.join(root, 'account');
  mkdirSync(path.join(cwd, '.agent'), { recursive: true }); mkdirSync(account);
  t.after(() => { assert.equal(path.dirname(root), path.resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(path.join(account, 'auth.json'), JSON.stringify({ device_token: 'member-device', device_code: 'D', user_code: 'member', device_name: 'test', api_url: api }));
  writeFileSync(path.join(cwd, '.agent', 'bound-project.yaml'), `project_code: ${projectCode}\napi_url: ${api}\nbound_at: today\n`);
  async function command(args, input = '', env = {}) {
    const child = spawn(process.execPath, [cli, ...args], { cwd, windowsHide: true,
      env: { ...process.env, TSP_HOME: account, TSP_API_URL: api, ...env } });
    let out = '', err = ''; child.stdout.setEncoding('utf8').on('data', x => out += x);
    child.stderr.setEncoding('utf8').on('data', x => err += x);
    const closing = once(child, 'close'); child.stdin.end(input); const [code] = await closing;
    return { code, out, err, json: () => JSON.parse(out) };
  }
  async function mcp(frames, flags = [], env = {}) {
    const result = await command(['mcp', ...flags], [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }, ...frames]
      .map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n', env);
    assert.equal(result.code, 0, result.err); return result.out.trim().split('\n').map(x => JSON.parse(x));
  }
  const tool = (name, args, flags = []) => command(['tools', 'call', name, '--input', JSON.stringify(args), ...flags]);
  return { cwd, command, mcp, tool };
}

test('AC-S1-03 tsp mcp --agent isolates collaboration tools and keeps the derived token in process', async t => {
  const observed = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    observed.push({ path: req.url, auth: req.headers.authorization, input: JSON.parse(raw) });
    res.end(JSON.stringify({ ok: true, data: req.url.endsWith('/derive')
      ? { session_token: 'derived-only-secret', agent: { agent_code: source } } : { ok: true } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const f = workspaceClient(t, 'http://127.0.0.1:' + server.address().port, project);
  const frames = await f.mcp([{ id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'list_project_agents', arguments: { projectCode: project } } },
    { id: 4, method: 'tools/call', params: { name: 'poll_agent_inbox', arguments: { recover_open: true, cursor: run } } },
    { id: 5, method: 'tools/call', params: { name: 'poll_agent_inbox', arguments: { a2a_task_code: run } } },
    { id: 6, method: 'tools/call', params: { name: 'reply_agent_task', arguments: { a2a_task_code: run, content: 'OK', idempotency_key: 'reply-1' } } },
    { id: 7, method: 'tools/call', params: { name: 'list_project_agents', arguments: { projectCode: project, limit: 5, cursor: run } } },
    { id: 8, method: 'tools/call', params: { name: 'agent_collaboration', arguments: { command: { action: 'list' } } } },
    { id: 9, method: 'tools/call', params: { name: 'agent_collaboration', arguments: { projectCode: project, command: { action: 'list' } } } }],
  ['--agent', '@alice/codex']);
  assert.deepEqual(frames[1].result.tools.map(v => v.name).sort(),
    ['agent_collaboration', 'list_project_agents', 'poll_agent_inbox', 'reply_agent_task', 'send_agent_message']);
  const sessions = frames[1].result.tools.find(v => v.name === 'agent_collaboration');
  assert.deepEqual(sessions.inputSchema.required.sort(), ['command', 'projectCode']);
  assert.match(frames[7].error.message, /projectCode/);
  assert.equal(frames[8].result.structuredContent.ok, true);
  assert.match(frames[0].result.instructions, /@alice\/codex/);
  assert.ok(frames[0].result.instructions.includes(source));
  assert.match(frames[0].result.instructions, /list_project_agents/);
  assert.match(frames[0].result.instructions, /tsp project list/);
  assert.match(frames[0].result.instructions, /projectCode/);
  assert.match(frames[0].result.instructions, /私有.*target_agent_code/);
  const inbox = frames[1].result.tools.find(tool => tool.name === 'poll_agent_inbox');
  assert.match(inbox.description, /tsp task status <task_code>/);
  assert.doesNotMatch([frames[0].result.instructions, inbox.description].join(' '), /get_task|get_connection_context|search_tools/);
  const inputs = name => frames[1].result.tools.find(tool => tool.name === name).inputSchema.properties;
  for (const key of ['limit', 'cursor']) assert.ok(inputs('list_project_agents')[key]);
  for (const key of ['recover_open', 'a2a_task_code', 'cursor']) assert.ok(inputs('poll_agent_inbox')[key]);
  assert.ok(inputs('reply_agent_task').idempotency_key);
  assert.deepEqual(observed.map(o => [o.path, o.auth]), [
    ['/agents/sessions/derive', 'Bearer member-device'], ['/agents/' + source + '/heartbeat', 'Bearer derived-only-secret'],
    ['/agents/tools/list_project_agents', 'Bearer derived-only-secret'],
    ['/agents/tools/poll_agent_inbox', 'Bearer derived-only-secret'],
    ['/agents/tools/poll_agent_inbox', 'Bearer derived-only-secret'],
    ['/agents/tools/reply_agent_task', 'Bearer derived-only-secret'],
    ['/agents/tools/list_project_agents', 'Bearer derived-only-secret'],
    ['/agents/tools/agent_collaboration', 'Bearer derived-only-secret'],
  ]);
  assert.deepEqual(observed[2].input, { projectCode: project }, 'omit new arguments when talking to an older service');
  assert.deepEqual(observed[6].input, { projectCode: project, limit: 5, cursor: run });
  assert.deepEqual(observed[7].input, { projectCode: project, command: { action: 'list' } });
  assert.equal(observed[3].input.recover_open, true);
  assert.equal(observed[3].input.cursor, run);
  assert.equal(observed[4].input.a2a_task_code, run);
  assert.equal(observed[5].input.idempotency_key, 'reply-1');
  assert.equal(JSON.stringify(frames).includes('derived-only-secret'), false);
  assert.equal(readFileSync(path.join(f.cwd, '..', 'account', 'auth.json'), 'utf8').includes('derived-only-secret'), false);
  for (const [name, expected] of [['codex', 'codex'], ['dsh-mcp-client', 'dsh'], ['unknown-tool', undefined]]) {
    const input = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name } } };
    const result = await f.command(['mcp', '--agent', '@alice/codex'], JSON.stringify(input) + '\n');
    assert.equal(result.code, 0, result.err);
    assert.equal(observed.at(-2).input.harness_kind, expected);
  }
});

test('local collaboration separates directory-only sessions, explicit project selection, device commands and standard stdio', async t => {
  const seen = [];
  const server = createServer((req, res) => {
    req.resume();
    seen.push(req.url);
    res.end(JSON.stringify({ ok: true, data: {} }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const f = workspaceClient(t, 'http://127.0.0.1:' + server.address().port, project);
  const agent = { TSP_AGENT_HANDLE: '@alice/codex', TSP_AGENT_CODE: source, TSP_AGENT_SESSION_TOKEN: 'temporary-session' };
  const call = (id, name) => ({ id, method: 'tools/call', params: { name, arguments: {} } });
  const [start, tools, inbox] = await f.mcp([{ id: 2, method: 'tools/list' }, call(3, 'poll_agent_inbox')],
    ['--read-only', '--lock-project', '--project', run], agent);
  assert.deepEqual(tools.result.tools.map(tool => tool.name), ['list_project_agents']);
  assert.match(start.result.instructions, /只读/);
  assert.match(start.result.instructions, /固定项目/);
  assert.ok(start.result.instructions.includes(run) && !start.result.instructions.includes(project));
  assert.doesNotMatch(start.result.instructions, /poll_agent_inbox|send_agent_message|reply_agent_task/);
  assert.match(inbox.error.message, /只读.*list_project_agents/);
  const [, missing, task] = await f.mcp([call(2, 'list_project_agents'), call(3, 'get_task')], [], agent);
  assert.match(missing.error.message, /tsp project list.*projectCode/);
  assert.match(task.error.message, /tsp task status <task_code>/);
  assert.deepEqual(seen, Array(2).fill('/agents/' + source + '/heartbeat'), 'invalid calls stay local');
  const [projectAgent, privateRequest] = await f.mcp([{
    id: 2, method: 'tools/call', params: { name: 'send_agent_message',
      arguments: { target_agent_code: project, content: 'test', visibility: 'private' } },
  }], ['--project', run], agent);
  assert.match(projectAgent.result.instructions, /默认项目.*私有.*不带 --project/s);
  assert.match(privateRequest.error.message, /私有.*不带 --project/);
  assert.ok(!seen.some(path => path.endsWith('/send_agent_message')));
  const noHandle = await f.command(['mcp'], '', { ...agent, TSP_AGENT_HANDLE: '' });
  assert.equal(noHandle.code, 1);
  assert.match(noHandle.err, /invalid_agent_handle/);
  assert.doesNotMatch(noHandle.err, /temporary-session/);
  const invalidProject = await f.command(['mcp', '--project', 'not-a-code'], '', agent);
  assert.equal(invalidProject.code, 1);
  assert.match(invalidProject.err, /invalid_project_code/);
  const [normal, standard] = await f.mcp([{ id: 2, method: 'tools/list' }]);
  assert.match(normal.result.instructions, /get_connection_context/);
  assert.equal(standard.result.tools.some(tool => tool.name === 'poll_agent_inbox'), false);
  assert.equal(standard.result.tools.some(tool => tool.name === 'agent_collaboration'), false);
  const help = await f.command(['mcp', '--help']);
  for (const step of ['get_connection_context', 'list_project_agents', 'tsp project list', 'tsp task status']) assert.ok(help.out.includes(step));
});

test('CLI retains the stdio schemas and adds the shared HTTP workspace tools', async t => {
  const f = await fixture(t);
  const cliTools = (await f.command(['tools', 'list'])).json().data;
  const frames = await f.mcp([{ id: 2, method: 'tools/list' }]);
  const workspaceNames = new Set(agentWorkspaceActions.map(action => action.name));
  assert.deepEqual(cliTools.filter(tool => !workspaceNames.has(tool.name)), frames[1].result.tools);
  assert.ok(!frames[1].result.tools.some(tool => ['supplement_task_evidence', 'assign_task_review'].includes(tool.name)));
  assert.deepEqual(cliTools.filter(tool => workspaceNames.has(tool.name)).map(tool => tool.name),
    agentWorkspaceActions.map(action => action.name));
  for (const name of ['search_memory', 'read_memory_source', 'list_project_materials', 'glob_project_materials', 'grep_project_materials', 'read_project_material', 'query_project_wiki_graph', 'read_code_catalog', 'query_code_graph', 'query_local_code', 'request_code_analysis', 'get_code_analysis_status', 'list_project_skills', 'read_project_skill']) {
    assert.ok(cliTools.some(tool => tool.name === name), name);
  }
  assert.equal(cliTools.some(tool => tool.name === 'edit_personal_memory'), false);
  assert.deepEqual(cliTools.find(tool => tool.name === 'request_code_analysis').annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  assert.equal(cliTools.find(tool => tool.name === 'get_code_analysis_status').annotations.readOnlyHint, true);
  const listSchema = cliTools.find(tool => tool.name === 'list_project_materials').inputSchema;
  assert.ok(!listSchema.required?.includes('limit'), 'input defaults must not become required model arguments');
  const turns = ['search_memory', 'read_memory_brief', 'read_memory_source', 'read_project_material', 'query_project_wiki_graph', 'finish_memory_read'];
  for (const name of turns) {
    const tool = cliTools.find(tool => tool.name === name);
    assert.deepEqual(tool.inputSchema.properties.turn.required, name === 'finish_memory_read' ? ['goal', 'receipt'] : ['goal']);
    for (const field of ['goal', 'receipt', 'gap']) assert.ok(tool.inputSchema.properties[field], `${name}.${field}`);
  }
  const managed = (await f.command(['tools', 'list', '--allow-personal-management'])).json().data;
  assert.deepEqual(managed.filter(tool => !workspaceNames.has(tool.name)),
    (await f.mcp([{ id: 2, method: 'tools/list' }], ['--allow-personal-management']))[1].result.tools);
  assert.equal(managed.find(tool => tool.name === 'withdraw_personal_memory').annotations.readOnlyHint, false);
  const omitted = await f.mcp([{ id: 2, method: 'tools/call', params: { name: 'read_code_catalog' } },
    { id: 3, method: 'tools/call', params: { name: 'list_project_materials' } },
    { id: 4, method: 'tools/call', params: { name: 'list_project_materials', arguments: null } }]);
  assert.ok(omitted[1].result); assert.ok(omitted[2].result); assert.equal(omitted[3].error.code, -32602);
});

test('standalone tool calls and stdio forward the same server-owned turn protocol', async t => {
  const f = await fixture(t);
  const goal = 'diagnosis';
  const first = { query: '重试失败', alternates: ['RetryError'], scope: 'project',
    dateFrom: '2026-11-01T00:00:00Z', dateTo: '2026-12-01T00:00:00Z', budgetChars: 1800 };
  const steps = [
    ['search_memory', first, { ...first, kind: 'search' }],
    ['read_memory_brief', { scope: 'project' }, { kind: 'brief', scope: 'project' }],
    ['read_memory_source', { scope: 'project', source }, { kind: 'source', scope: 'project', source }],
    ['read_project_material', { sourceCitation: source, offset: 5, limit: 10 }, { kind: 'material', source, offset: 5, limit: 10 }],
    ['finish_memory_read', { reason: 'clarify' }, { kind: 'finish', reason: 'clarify' }],
  ];
  let receipt;
  for (const [index, [name, args, action]] of steps.entries()) {
    const gap = index === steps.length - 1 ? '缺少上线记录' : undefined;
    const turn = { goal, ...(receipt ? { receipt } : {}), ...(gap ? { gap } : {}) };
    const input = { ...args, ...(index % 2 === 0 ? turn : { turn }) };
    const expected = { receipt: `opaque-server-token-${index}`, status: gap ? 'clarify' : 'continue',
      evidence: gap ? [] : [{ source, kind: 'documented', data: { text: '项目原文' } }],
      remaining: { calls: steps.length - index - 1, chars: 800, expiresAt: '2026-12-07T00:10:00Z' },
      gaps: gap ? [gap] : [], expanded: [], actions: [] };
    f.override(expected);
    let result;
    if (index % 2 === 0) {
      const command = await f.tool(name, input);
      assert.equal(command.code, 0, command.out + command.err);
      result = command.json().data;
    } else {
      const [, frame] = await f.mcp([{ id: 2, method: 'tools/call', params: { name, arguments: input } }]);
      assert.ok(frame.result && !frame.result.isError, JSON.stringify(frame));
      result = frame.result;
    }
    assert.equal(result.content.length, 1);
    const response = JSON.parse(result.content[0].text);
    assert.deepEqual(response, expected);
    assert.deepEqual(f.requests.at(-1), { method: 'POST', path: `/projects/${project}/memory/read-turn`, query: {}, body: { ...turn, action } });
    receipt = response.receipt;
  }
  const count = f.requests.length;
  const invalid = [
    ['search_memory', { query: 'test', turn: { goal } }],
    ['search_memory', { ...first, turn: { goal }, context_receipt: 'legacy' }],
    ['search_memory', { ...first, turn: { goal }, kind: 'brief' }],
    ['read_memory_source', { source, turn: { goal, receipt } }],
    ['read_project_material', { path: 'project/example.md', turn: { goal, receipt } }],
    ['read_project_material', { sourceCitation: source, startLine: 2, turn: { goal, receipt } }],
    ['finish_memory_read', { reason: 'sufficient', turn: { goal } }],
    ['finish_memory_read', { reason: 'sufficient', goal }],
    ['search_memory', { ...first, receipt }],
    ['search_memory', { ...first, goal, turn: { goal, receipt } }],
  ];
  const frames = await f.mcp(invalid.map(([name, args], i) => ({ id: i + 2, method: 'tools/call', params: { name, arguments: args } })));
  assert.ok(frames.slice(1).every(frame => frame.error?.code === -32602));
  assert.match(frames.at(-1).error.message, /不能同时使用/);
  assert.equal(f.requests.length, count, 'invalid calls are rejected before contacting the server');
  const cli = await f.tool('finish_memory_read', { reason: 'sufficient', turn: { goal } });
  assert.notEqual(cli.code, 0);
  assert.match(cli.out + cli.err, /agent_invalid_input/);
  assert.equal(f.requests.length, count);
});

test('legacy source reads honor an explicit scope and keep an omitted scope compatible', async t => {
  const f = await fixture(t);
  const row = { source, scope: 'personal', state: 'preference', text: '格式先写验证' };
  f.override([row]);
  const personal = await f.tool('read_memory_source', { source, scope: 'personal' });
  assert.equal(personal.code, 0, personal.out + personal.err);
  assert.deepEqual(JSON.parse(personal.json().data.content[0].text), [row]);
  const unscoped = await f.tool('read_memory_source', { source });
  assert.equal(unscoped.code, 0, unscoped.out + unscoped.err);
  assert.deepEqual(JSON.parse(unscoped.json().data.content[0].text), [row]);
  const [, foreign] = await f.mcp([{ id: 2, method: 'tools/call', params: { name: 'read_memory_source', arguments: { source, scope: 'project' } } }]);
  assert.equal(foreign.result.isError, true);
  assert.match(foreign.result.content[0].text, /memory_invalid_sources/);
  assert.doesNotMatch(JSON.stringify(foreign), /格式先写验证/);
  assert.deepEqual(f.requests.map(request => request.body), [{ sources: [source], scope: 'personal' }, { sources: [source] }, { sources: [source], scope: 'project' }]);
});

test('strict agent connections publish only the scoped turn protocol and reject legacy tool and resource paths', async t => {
  const f = await fixture(t);
  const env = { TSP_MEMORY_REQUIRE_TURN: '1' };
  const hidden = ['read_memory_document', 'list_personal_memories', 'read_personal_memory'];
  const writes = ['propose_experience', 'record_experience_outcome'];
  const read = ['search_memory', 'read_memory_brief', 'read_memory_source', 'read_project_material', 'recall_experiences', 'finish_memory_read'];
  const flag = '--allow-project-experience-write';
  const goal = 'diagnosis', receipt = 'strict-fixture-receipt';
  const proposal = { scope: 'project', eventId: 'strict', conditions: { system: 'runner', version: '1', symptom: 'timeout' },
    recommendation: 'retry', observation: 'timed out', evidence: [{ kind: 'memory', quote: 'timed out', source }] };
  const frames = await f.mcp([
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'resources/list' },
    { id: 4, method: 'resources/read', params: { uri: 'tsp-memory://personal/preferences' } },
    ...hidden.map((name, index) => ({ id: index + 5, method: 'tools/call', params: { name, arguments: {} } })),
    { id: 8, method: 'tools/call', params: { name: 'search_memory', arguments: { query: 'retry', scope: 'project' } } },
    { id: 9, method: 'tools/call', params: { name: 'read_memory_brief', arguments: { scope: 'personal', turn: { goal } } } },
    { id: 10, method: 'tools/call', params: { name: 'finish_memory_read', arguments: { goal, reason: 'sufficient' } } },
    { id: 11, method: 'tools/call', params: { name: 'propose_experience', arguments: proposal } },
  ], [flag], env);
  const [initialize, list, resources, blocked] = frames;
  assert.match(initialize.result.instructions, /启用了必填轮次/);
  assert.doesNotMatch(initialize.result.instructions, /list_personal_memories|read_personal_memory/);
  assert.equal(initialize.result.capabilities.resources, undefined);
  assert.deepEqual(resources.result.resources, []);
  assert.equal(blocked.error.code, -32002);
  assert.ok(frames.slice(4).every(frame => frame.error?.code === -32602));
  assert.equal(f.requests.length, 0);
  const cliTools = (await f.command(['tools', 'list', flag], '', env)).json().data;
  const tools = list.result.tools;
  assert.deepEqual(cliTools.filter(tool => tools.some(item => item.name === tool.name)), tools);
  assert.ok(hidden.every(name => !tools.some(tool => tool.name === name)));
  for (const name of [...read, ...writes]) {
    const schema = tools.find(tool => tool.name === name).inputSchema;
    assert.ok(schema.required.includes('goal'), name);
    assert.ok(!schema.properties.turn && !schema.properties.context_receipt, name);
  }
  assert.ok(tools.find(tool => tool.name === 'finish_memory_read').inputSchema.required.includes('receipt'));
  assert.ok(tools.find(tool => tool.name === 'read_project_material').inputSchema.required.includes('sourceCitation'));
  assert.ok(tools.some(tool => tool.name === 'grep_project_materials'));
  f.override({ receipt, status: 'continue', evidence: [] });
  const done = await f.command(['tools', 'call', 'read_memory_brief', '--input', JSON.stringify({ goal, scope: 'personal' })], '', env);
  assert.equal(done.code, 0, done.out + done.err);
  const written = await f.command(['tools', 'call', 'propose_experience', flag, '--input', JSON.stringify({ ...proposal, goal, receipt })], '', env);
  assert.equal(written.code, 0, written.out + written.err);
  const [, finish] = await f.mcp([{ id: 2, method: 'tools/call', params: { name: 'finish_memory_read', arguments: { goal, receipt, reason: 'sufficient' } } }], ['--require-memory-turn']);
  assert.ok(finish.result && !finish.result.isError);
  assert.deepEqual(f.requests.map(item => item.body), [
    { goal, action: { kind: 'brief', scope: 'personal' } },
    { ...proposal, turn: { goal, receipt } },
    { goal, receipt, action: { kind: 'finish', reason: 'sufficient' } },
  ]);
});

test('a task-bound stdio process owns one receipt chain and closes it without exporting a reusable task token', async t => {
  const f = await fixture(t);
  const goal = 'diagnosis';
  const selectedTask = 'task-fixture-1';
  const tokenAt = index => `task-server-receipt-${index}`;
  f.override(body => ({ receipt: tokenAt(f.requests.length), status: body.action?.kind === 'finish'
    ? body.action.reason === 'clarify' ? 'clarify' : 'finished' : 'continue', evidence: [] }));
  const call = (id, name, args) => ({ id, method: 'tools/call', params: { name, arguments: args } });
  const proposal = { scope: 'project', eventId: 'task-experience', conditions: { system: 'runner', version: '1', symptom: 'timeout' },
    recommendation: 'retry', observation: 'timed out', evidence: [{ kind: 'memory', quote: 'timed out', source }] };
  const [, list, notStarted, first, changedGoal, changedProject, wrongReceipt, expanded, wrote, ended, reopened] = await f.mcp([
    { id: 2, method: 'tools/list' },
    call(3, 'finish_memory_read', { goal, reason: 'sufficient' }),
    call(4, 'search_memory', { goal, scope: 'project', query: 'timeout' }),
    call(5, 'read_memory_brief', { goal: 'context', scope: 'project' }),
    call(6, 'read_memory_brief', { goal, scope: 'project', projectCode: source }),
    call(7, 'read_memory_brief', { goal, scope: 'project', receipt: 'an-unrelated-receipt' }),
    call(8, 'read_memory_source', { goal, scope: 'project', source }),
    call(9, 'propose_experience', { ...proposal, goal }),
    call(10, 'finish_memory_read', { goal, reason: 'sufficient' }),
    call(11, 'read_memory_brief', { goal, scope: 'personal' }),
  ], ['--require-memory-turn', '--memory-task-id', selectedTask, '--allow-project-experience-write']);
  const finish = list.result.tools.find(item => item.name === 'finish_memory_read').inputSchema;
  assert.deepEqual(finish.required.sort(), ['goal', 'reason']);
  assert.ok(!Object.hasOwn(finish.properties, 'receipt'));
  for (const tool of list.result.tools.filter(tool => tool.inputSchema.required?.includes('goal'))) {
    assert.ok(!Object.hasOwn(tool.inputSchema.properties, 'needs'), tool.name + ' exposed host-bound evidence needs');
  }
  for (const [frame, code] of [[notStarted, 'memory_task_not_started'], [changedGoal, 'memory_task_context_mismatch'],
    [changedProject, 'memory_task_context_mismatch'], [wrongReceipt, 'memory_task_receipt_mismatch'], [reopened, 'memory_task_closed']]) {
    assert.equal(frame.result?.isError, true, JSON.stringify(frame));
    assert.match(frame.result.content[0].text, new RegExp(code));
  }
  for (const frame of [first, expanded, wrote, ended]) {
    const result = JSON.parse(frame.result.content[0].text);
    assert.equal(result.receiptManagedByHost, true);
    assert.ok(!Object.hasOwn(result, 'receipt'));
  }
  assert.deepEqual(f.requests.map(request => request.body), [
    { goal, action: { kind: 'search', scope: 'project', query: 'timeout' } },
    { goal, receipt: tokenAt(1), action: { kind: 'source', scope: 'project', source } },
    { ...proposal, turn: { goal, receipt: tokenAt(2) } },
    { goal, receipt: tokenAt(3), action: { kind: 'finish', reason: 'sufficient' } },
  ]);

  const [, other] = await f.mcp([call(2, 'read_memory_brief', { goal, scope: 'personal' })], [],
    { TSP_MEMORY_REQUIRE_TURN: '1', TSP_MEMORY_TASK_ID: selectedTask });
  assert.ok(other.result && !other.result.isError);
  assert.deepEqual(f.requests[4].body, { goal, action: { kind: 'brief', scope: 'personal' } });
  assert.equal(f.requests[5].body.receipt, tokenAt(5));
  assert.deepEqual(f.requests[5].body.action, { kind: 'finish', reason: 'clarify' });
  assert.equal(f.requests.length, 6);
  assert.doesNotMatch(JSON.stringify(f.requests), new RegExp(selectedTask));
});

test('the task host binds only the evidence needs selected for this question', async t => {
  const f = await fixture(t);
  const goal = 'context', needs = ['project_original', 'personal_preference'];
  f.override(body => ({ receipt: 'opaque-evidence-receipt', status: body.action.kind === 'finish' ? 'clarify' : 'continue',
    evidence: [], actions: ['search:personal'],
    proof: { missing: needs, citations: {}, available: [{ kind: 'brief', scope: 'personal' }] } }));
  const call = (id, name, args) => ({ id, method: 'tools/call', params: { name, arguments: args } });
  const [, first, altered, closed] = await f.mcp([
    call(2, 'search_memory', { goal, scope: 'personal', query: 'format' }),
    call(3, 'read_memory_brief', { goal, scope: 'personal', needs: ['project_original'] }),
    call(4, 'finish_memory_read', { goal, reason: 'clarify' }),
  ], ['--require-memory-turn', '--memory-task-id', 'evidence-needs', '--memory-task-needs', needs.join(',')]);
  assert.deepEqual(JSON.parse(first.result.content[0].text).proof.missing, needs);
  assert.deepEqual(JSON.parse(first.result.content[0].text).nextTools, ['read_memory_brief', 'finish_memory_read']);
  assert.match(altered.result.content[0].text, /memory_task_context_mismatch/u);
  assert.equal(JSON.parse(closed.result.content[0].text).status, 'clarify');
  assert.deepEqual(f.requests.map(row => row.body.needs), [needs, undefined]);
});

test('experience writes require the corresponding CLI or stdio opt-in, including inside a read turn', async t => {
  const f = await fixture(t);
  const personal = '--allow-personal-experience-write', shared = '--allow-project-experience-write';
  const proposer = 'propose_experience', outcome = 'record_experience_outcome', recall = 'recall_experiences';
  const turn = { goal: 'diagnosis', receipt: 'read-turn-fixture-receipt' };
  const conditions = { system: 'agent', version: '1.2', symptom: 'retry timeout' };
  const evidence = [{ kind: 'memory', source, quote: 'retry timed out' }];
  const proposal = { scope: 'project', eventId: 'proposal-1', conditions, recommendation: 'check elapsed time', observation: 'retry timed out', evidence };
  const result = { scope: 'personal', eventId: 'result-1', experience: run, expectedRevision: 1, outcome: 'support', observation: 'retry timed out again', evidence, turn };
  const defaultTools = (await f.command(['tools', 'list'])).json().data;
  assert.ok(defaultTools.some(tool => tool.name === recall && tool.annotations.readOnlyHint));
  assert.ok(defaultTools.every(tool => ![proposer, outcome].includes(tool.name)));
  const scoped = (await f.command(['tools', 'list', shared])).json().data;
  const [, listing] = await f.mcp([{ id: 2, method: 'tools/list' }], [personal]);
  for (const name of [proposer, outcome]) {
    assert.deepEqual(scoped.find(tool => tool.name === name).inputSchema.properties.scope.enum, ['project']);
    assert.deepEqual(listing.result.tools.find(tool => tool.name === name).inputSchema.properties.scope.enum, ['personal']);
  }
  assert.notEqual((await f.tool(proposer, proposal)).code, 0);
  assert.notEqual((await f.tool(proposer, { ...proposal, allowProjectExperienceWrite: true })).code, 0);
  assert.notEqual((await f.tool(proposer, { ...proposal, allowPersonalExperienceWrite: true }, [shared])).code, 0);
  assert.notEqual((await f.tool(proposer, proposal, [personal])).code, 0);
  const mixed = await f.tool(proposer, { ...proposal, goal: turn.goal, turn }, [shared]);
  assert.notEqual(mixed.code, 0);
  assert.match(mixed.out + mixed.err, /不能同时使用/);
  assert.notEqual((await f.command(['mcp', '--read-only', shared])).code, 0);
  const [, blocked] = await f.mcp([{ id: 2, method: 'tools/call', params: { name: outcome, arguments: result } }], [shared]);
  assert.equal(blocked.error?.code, -32602);
  assert.deepEqual(f.requests, []);
  const proposed = await f.tool(proposer, proposal, [shared]);
  assert.equal(proposed.code, 0, proposed.err + proposed.out);
  const resultFields = { ...result };
  delete resultFields.turn;
  const [, recorded] = await f.mcp([{ id: 2, method: 'tools/call', params: { name: outcome, arguments: { ...resultFields, ...turn } } }], [personal]);
  assert.ok(recorded.result && !recorded.result.isError, JSON.stringify(recorded));
  const search = { scope: 'project', conditions, query: 'retry' };
  assert.equal((await f.tool(recall, search)).code, 0);
  assert.equal((await f.tool(recall, { ...search, turn })).code, 0);
  assert.deepEqual(f.requests.map(({ method, path, body }) => [method, path, body]), [
    ['POST', `/projects/${project}/memory/experiences/propose`, proposal],
    ['POST', `/projects/${project}/memory/experiences/outcome`, result],
    ['POST', `/projects/${project}/memory/experiences/search`, search],
    ['POST', `/projects/${project}/memory/read-turn`, { ...turn, action: { kind: 'experiences', ...search } }],
  ]);
});

test('hosted analysis CLI tools and MCP use the same project API and keep mutations separate from personal governance', async t => {
  const f = await fixture(t);
  const input = { repository_codes: [source], idempotency_key: 'hosted-tool-fixture' };
  assert.equal((await f.tool('request_code_analysis', input)).code, 0);
  const frames = await f.mcp([{ id: 2, method: 'tools/call', params: { name: 'request_code_analysis', arguments: input } },
    { id: 3, method: 'tools/call', params: { name: 'get_code_analysis_status', arguments: { job_code: run } } },
    { id: 4, method: 'tools/call', params: { name: 'get_code_analysis_status', arguments: {} } }]);
  assert.ok(frames.slice(1).every(frame => frame.result && !frame.result.isError));
  assert.deepEqual(f.requests.slice(0, 2).map(({ method, path, body }) => ({ method, path, body })), Array.from({ length: 2 }, () => ({ method: 'POST', path: `/projects/${project}/code-understanding/analyses`, body: input })));
  assert.equal(f.requests[2].path, `/projects/${project}/code-understanding/analyses/${run}`);
  assert.equal(f.requests[3].path, `/projects/${project}/code-understanding/analyses`);
  const before = f.requests.length;
  assert.notEqual((await f.tool('request_code_analysis', { ...input, local_path: 'C:\\private' })).code, 0);
  assert.equal(f.requests.length, before, 'tool inputs cannot inject local paths or a foreign project');
  f.deny();
  assert.notEqual((await f.tool('request_code_analysis', input)).code, 0, 'the server remains the final authorization gate');
});

test('docs creation and upload help and MCP discovery direct each kind of evidence to its owner', async t => {
  const f = await fixture(t);
  const frames = await f.mcp([{ id: 2, method: 'tools/list' }]);
  const guidance = [frames[1].result.tools.find(item => item.name === 'list_project_materials').description];
  for (const args of [['docs', '--help'], ['docs', 'create', '--help'], ['docs', 'upload', '--help']]) {
    const help = await f.command(args);
    assert.equal(help.code, 0, help.err);
    guidance.push(help.out);
  }
  for (const message of guidance) {
    assert.match(message, /长期复用/);
    assert.match(message, /源码包[^。；\n]*tsp task submit/);
    assert.match(message, /日志[^。；\n]*tsp test execution record/);
    assert.match(message, /截图[^。；\n]*tsp defect report/);
  }
  assert.equal(f.requests.length, 0, 'help and model tool discovery are local reads');
});

test('CLI and stdio resume a PostgreSQL read turn across independent processes', {
  skip: !process.env.TSP_TEST_RUN_FILE && 'Run with scripts/run-tests.mjs to create an isolated PostgreSQL database',
}, async t => {
  const { createHttpTestContext, insertUser, insertTeam } = await import('./http-test-helpers.mjs');
  const { schema } = await import('@team-synergy/persistence');
  const { reconcileProjectMaterialIndexes } = await import('@team-synergy/application');
  const oldMemory = process.env.TSP_MEMORY_ENABLED;
  process.env.TSP_MEMORY_ENABLED = '1';
  let fixture;
  try { fixture = await createHttpTestContext(import.meta.url); }
  finally {
    if (oldMemory === undefined) delete process.env.TSP_MEMORY_ENABLED;
    else process.env.TSP_MEMORY_ENABLED = oldMemory;
  }
  t.after(() => fixture.cleanup());
  const { db, apiUrl } = fixture;
  const owner = await insertUser(db, { account: 'turn.reader', displayName: 'Turn reader' });
  const team = await insertTeam(db, { name: 'Turn team' });
  const date = '2026-12-07T00:00:00Z';
  const [project] = await db.insert(schema.projects).values({ team_id: team.id, owner_principal_id: owner.id,
    name: 'Turn project', member_policy: 'private', created_at: date }).returning();
  await db.insert(schema.devices).values({ principal_id: owner.id, device_name: 'CLI fixture',
    credential_hash: createHash('sha256').update('member-device').digest('hex'), created_at: date });
  const title = 'RetryTurnFixture', body = '甲🙂乙丙丁。重试时先检查状态。';
  const [document] = await db.insert(schema.projectDocuments).values({ project_id: project.id, title, content: body,
    created_by: owner.id, created_at: date, updated_by: owner.id, updated_at: date }).returning();
  const [revision] = await db.insert(schema.projectDocumentRevisions).values({ document_id: document.id, title,
    content: body, change_summary: 'initial', revision: 1, created_by: owner.id, created_at: date }).returning();
  await reconcileProjectMaterialIndexes(db, project.id);
  const f = workspaceClient(t, apiUrl, project.code);
  const goal = 'diagnosis';
  async function tool(name, args) {
    const result = await f.tool(name, args);
    assert.equal(result.code, 0, result.out + result.err);
    return JSON.parse(result.json().data.content[0].text);
  }
  const listed = await f.command(['tools', 'list']);
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(await db.select().from(schema.memoryReadTurns), []);
  const first = await tool('search_memory', { scope: 'project', query: title, turn: { goal } });
  assert.equal(first.status, 'continue');
  assert.match(first.receipt, /^.{16,160}$/);
  assert.ok(first.evidence.some(item => item.source === revision.code), JSON.stringify(first.evidence));
  const [, frame] = await f.mcp([{ id: 2, method: 'tools/call', params: { name: 'read_project_material', arguments: {
    sourceCitation: revision.code, offset: 3, limit: 2, turn: { goal, receipt: first.receipt, gap: '需要逐字核对修订' },
  } } }]);
  assert.ok(frame.result && !frame.result.isError, JSON.stringify(frame));
  const next = JSON.parse(frame.result.content[0].text);
  assert.equal(next.status, 'continue');
  assert.notEqual(next.receipt, first.receipt);
  assert.ok(next.evidence.some(item => item.source === revision.code && item.data.text === '乙丙'), JSON.stringify(next.evidence));
  assert.ok(next.remaining.calls < first.remaining.calls);
  const finished = await tool('finish_memory_read', { reason: 'sufficient', turn: { goal, receipt: next.receipt } });
  assert.equal(finished.status, 'finished');
  const rows = await db.select().from(schema.memoryReadTurns);
  assert.ok(rows.length);
  const legacy = await f.tool('read_memory_brief', { scope: 'project' });
  assert.equal(legacy.code, 0, legacy.out + legacy.err);
  assert.ok(JSON.parse(legacy.json().data.content[1].text).context_receipt);
  assert.deepEqual(await db.select().from(schema.memoryReadTurns), rows);

  const call = (id, name, args) => ({ id, method: 'tools/call', params: { name, arguments: args } });
  const [, lookup, expand, close] = await f.mcp([
    call(2, 'search_memory', { goal, scope: 'project', query: title }),
    call(3, 'read_memory_source', { goal, scope: 'project', source: revision.code }),
    call(4, 'finish_memory_read', { goal, reason: 'sufficient' }),
  ], ['--require-memory-turn', '--memory-task-id', 'one-diagnosis']);
  const output = [lookup, expand, close].map(response => {
    assert.ok(response.result && !response.result.isError, JSON.stringify(response));
    return JSON.parse(response.result.content[0].text);
  });
  assert.ok(output.every(result => result.receiptManagedByHost && result.receipt === undefined));
  assert.ok(output[0].evidence.some(item => item.source === revision.code && item.kind === 'navigation'));
  assert.ok(output[1].evidence.some(item => item.kind === 'documented' && item.data.text === body));
  assert.ok(output[1].expanded.includes(revision.code));
  assert.equal(output[2].status, 'finished');
  const allTurns = await db.select().from(schema.memoryReadTurns);
  assert.equal(allTurns.length, rows.length + 1);
  assert.ok(allTurns.every(turn => turn.status === 'finished'));
});

test('CLI and stdio MCP read the same skill directory and Unicode pages from the real project API', {
  skip: !process.env.TSP_TEST_RUN_FILE && 'Run with scripts/run-tests.mjs to create an isolated PostgreSQL database',
}, async t => {
  const { createHttpTestContext, insertUser, insertTeam, insertMember } = await import('./http-test-helpers.mjs');
  const { schema } = await import('@team-synergy/persistence');
  const { createSkillsUseCases } = await import('@team-synergy/application');
  const context = await createHttpTestContext(import.meta.url);
  t.after(() => context.cleanup());
  const owner = await insertUser(context.db, { account: 'reader.owner', displayName: 'Owner' });
  const viewer = await insertUser(context.db, { account: 'reader.viewer', displayName: 'Viewer' });
  const team = await insertTeam(context.db, { name: 'Reader team' });
  const [project] = await context.db.insert(schema.projects).values({ team_id: team.id, name: 'Reader project', owner_principal_id: owner.id,
    member_policy: 'private', created_at: '2026-11-12T00:00:00Z' }).returning();
  await insertMember(context.db, { principalId: viewer.id, projectId: project.id, role: 'viewer', displayName: 'Viewer' });
  await context.db.insert(schema.devices).values({ principal_id: viewer.id, device_name: 'Fixture device',
    credential_hash: createHash('sha256').update('member-device').digest('hex'), created_at: '2026-11-12T00:00:00Z' });
  const skills = createSkillsUseCases(context.db);
  const actor = { principalCode: owner.code };
  const file = (path, content) => ({ path, content_base64: Buffer.from(content).toString('base64') });
  const entry = '---\nname: reader\ndescription: Fixture reading guide\n---\nRead references/guide.md';
  const reference = '甲🙂乙丙';
  const script = 'FIXTURE_SCRIPT_BODY_MARKER';
  const binary = Buffer.from([0xff, 0x80, 0]);
  const files = [file('SKILL.md', entry), file('references/guide.md', reference), file('scripts/check.sh', script), file('assets/fixture.bin', binary)];
  const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data; };
  for (const [generation, alias] of ['first', 'second'].entries()) {
    const skill = ok(await skills.createSkill({ ...actor, input: { scope_type: 'project', scope_code: project.code, files } }));
    ok(await skills.publishSkill({ ...actor, code: skill.code, revision: 1 }));
    ok(await skills.installSkill({ ...actor, projectCode: project.code, code: skill.code, input: { alias, revision: 1, enabled: true, base_generation: generation } }));
  }
  const f = workspaceClient(t, context.apiUrl, project.code);
  async function both(name, args) {
    const [command, frames] = await Promise.all([f.tool(name, args), f.mcp([{ id: 2, method: 'tools/call', params: { name, arguments: args } }])]);
    assert.equal(command.code, 0, command.out + command.err);
    assert.deepEqual(frames[1].result, command.json().data);
    return JSON.parse(frames[1].result.content[0].text);
  }
  const first = await both('list_project_skills', { limit: 1 });
  const second = await both('list_project_skills', { limit: 1, offset: first.nextOffset });
  assert.deepEqual([first.items[0].alias, second.items[0].alias, first.nextOffset, second.nextOffset], ['first', 'second', 1, null]);
  assert.equal(first.items[0].revision, 1);
  assert.doesNotMatch(JSON.stringify(first), /files|scripts\/check\.sh|FIXTURE_SCRIPT_BODY_MARKER|content_base64/);
  const selected = { skill: first.items[0].skill_code, revision: first.items[0].revision };
  const guide = await both('read_project_skill', selected);
  assert.equal(guide.content, entry);
  assert.ok(guide.paths.includes('references/guide.md'));
  const referencePath = 'references/guide.md';
  const page = await both('read_project_skill', { ...selected, path: referencePath, limit: 2 });
  const last = await both('read_project_skill', { ...selected, path: referencePath, limit: 2, offset: page.nextOffset });
  assert.equal(page.content, '甲🙂');
  assert.equal(page.content + last.content, reference);
  assert.equal(last.nextOffset, null);
  assert.equal(last.sha256, createHash('sha256').update(reference).digest('hex'));
  const attachment = await both('read_project_skill', { ...selected, path: 'assets/fixture.bin' });
  assert.equal(attachment.encoding, 'binary');
  assert.ok(!('content' in attachment));
  assert.equal(attachment.download, `tsp skill sync --project ${project.code}`);
  const sync = await f.command(attachment.download.split(' ').slice(1));
  assert.equal(sync.code, 0, sync.out + sync.err);
  assert.deepEqual(readFileSync(path.join(sync.json().data.skills_directory, 'first', 'assets', 'fixture.bin')), binary);
  ok(await skills.reviseSkill({ ...actor, code: selected.skill, input: { base_revision: 1, files, change_summary: 'Second release' } }));
  ok(await skills.publishSkill({ ...actor, code: selected.skill, revision: 2 }));
  ok(await skills.installSkill({ ...actor, projectCode: project.code, code: selected.skill,
    input: { alias: 'first', revision: 2, enabled: true, base_generation: 2 } }));
  const staleCLI = await f.tool('read_project_skill', selected);
  assert.equal(staleCLI.json().error.code, 'skill_revision_conflict');
  const staleMCP = await f.mcp([{ id: 2, method: 'tools/call', params: { name: 'read_project_skill', arguments: selected } }]);
  assert.equal(staleMCP[1].result.isError, true);
  assert.match(staleMCP[1].result.content[0].text, /skill_revision_conflict/);
});

test('explicit governance checks project applicability before writing and never returns history or withdrawn text', async t => {
  const f = await fixture(t);
  const edited = await f.tool('edit_personal_memory', { source, expectedRevision: 1, text: '先列验证证据' }, ['--allow-personal-management']);
  assert.equal(edited.code, 0, edited.out + edited.err);
  const view = JSON.parse(edited.json().data.content[0].text);
  assert.equal(view.revision, 2); assert.equal(view.currentSourcesVerified, false);
  assert.equal('history' in view, false); assert.ok(!edited.out.includes('历史私密哨兵'));
  const frames = await f.mcp([{ id: 2, method: 'tools/call', params: { name: 'withdraw_personal_memory', arguments: { source, expectedRevision: 2 } } }], ['--allow-personal-management']);
  const withdrawn = JSON.parse(frames[1].result.content[0].text);
  assert.equal(withdrawn.status, 'withdrawn'); assert.equal('text' in withdrawn, false); assert.equal('history' in withdrawn, false);
  assert.equal((await f.tool('edit_personal_memory', { source, expectedRevision: 2, text: 'stale' }, ['--allow-personal-management'])).json().error.code, 'memory_source_changed');
  f.foreignPersonal(); const before = f.requests.length;
  assert.equal((await f.tool('edit_personal_memory', { source, expectedRevision: 3, text: 'foreign' }, ['--allow-personal-management'])).json().error.code, 'memory_scope_mismatch');
  assert.deepEqual(f.requests.slice(before).map(row => row.method), ['GET'], 'foreign applicability is rejected before mutation');
});

test('remote tour context is tied to the node page so unrelated overview text cannot defeat pagination', async t => {
  const f = await fixture(t);
  f.override({ nodes: [{ id: 'selected', run_code: run }], tour: Array.from({ length: 40 }, (_, n) => ({
    title: String(n), description: 'x'.repeat(4000), run_code: run, node_ids: ['selected'] })), evidence: [] });
  const result = await f.tool('query_code_graph', { run_code: run, limit: 1 });
  assert.equal(result.code, 0, result.out + result.err);
  const value = JSON.parse(result.json().data.content[0].text);
  assert.equal(value.tour_truncated, true); assert.equal(value.tour_scope, 'selected_nodes'); assert.ok(result.out.length < 20000);
});

test('all four material operations and code queries use identical inputs and results across transports', async t => {
  const f = await fixture(t);
  const cases = [
    ['list_project_materials', {}], ['glob_project_materials', { pattern: 'requirement/**' }],
    ['grep_project_materials', { pattern: '审核', contextLines: 2 }],
    ['read_project_material', { sourceCitation: source, limit: 600 }],
    ['query_project_wiki_graph', { path: `project/${source}.md`, hops: 1, direction: 'both', includeHierarchy: false }],
    ['read_code_catalog', {}], ['query_code_graph', { run_code: run, query: 'refund', limit: 5 }],
  ];
  for (const [name, args] of cases) {
    const fromCli = await f.tool(name, args); assert.equal(fromCli.code, 0, fromCli.err);
    const frames = await f.mcp([{ id: 2, method: 'tools/call', params: { name, arguments: args } }]);
    assert.deepEqual(fromCli.json().data, frames[1].result);
    assert.deepEqual(f.requests.at(-1), f.requests.at(-2), name);
  }
  const aliases = [
    [['docs', 'index'], 'list_project_materials', {}],
    [['docs', 'glob', 'project/**'], 'glob_project_materials', { pattern: 'project/**' }],
    [['docs', 'grep', '退款', '--mode', 'regex'], 'grep_project_materials', { pattern: '退款', mode: 'regex' }],
    [['docs', 'read', `project/${source}.md`, '--start-line', '2'], 'read_project_material', { path: `project/${source}.md`, startLine: 2 }],
    [['docs', 'graph', '--path', `project/${source}.md`, '--hops', '1'], 'query_project_wiki_graph', { path: `project/${source}.md`, hops: 1 }],
  ];
  for (const [command, name, args] of aliases) {
    const result = await f.command(command); assert.equal(result.code, 0, result.out + result.err);
    assert.deepEqual(result.json().data, (await f.tool(name, args)).json().data);
  }
});

test('invalid selectors, injected actors, disabled mutations and authorization failures fail closed', async t => {
  const f = await fixture(t);
  for (const [name, args] of [
    ['read_project_skill', { skill: source }], ['list_project_skills', { project: source }],
    ['read_project_material', { path: '../private' }], ['read_project_material', { sourceCitation: source, path: 'project/*' }],
    ['grep_project_materials', { pattern: 'refund', principalCode: 'other' }],
    ['query_code_graph', { run_code: run, view_code: source }],
    ['edit_personal_memory', { source, expectedRevision: 1, text: '中文' }],
  ]) {
    const cliResult = await f.tool(name, args); assert.equal(cliResult.json().error.code, 'agent_invalid_input');
    const frames = await f.mcp([{ id: 2, method: 'tools/call', params: { name, arguments: args } }]);
    assert.equal(frames[1].error.code, -32602);
  }
  assert.equal(f.requests.length, 0);
  f.deny();
  assert.equal((await f.tool('list_project_materials', {})).json().error.code, 'project_forbidden');
  const frames = await f.mcp([{ id: 2, method: 'tools/call', params: { name: 'list_project_materials', arguments: {} } }]);
  assert.equal(frames[1].result.isError, true); assert.match(frames[1].result.content[0].text, /project_forbidden/);
});

test('local code never opens another project run or silently substitutes a missing snapshot; oversize results ask for pagination', async t => {
  const f = await fixture(t);
  const dir = path.join(f.cwd, '.agent', 'code-understanding', 'runs', run); mkdirSync(dir, { recursive: true });
  const local = { schema_version: 1, project_code: source, repository_code: source, run_code: run, snapshot: null, batch: { id: 'ua-overview' } };
  writeFileSync(path.join(dir, 'run.json'), JSON.stringify(local));
  assert.equal((await f.tool('query_local_code', { run, command: 'context', query: 'refund' })).json().error.code, 'code_project_mismatch');
  assert.equal(f.requests.length, 0, 'foreign run rejected before any query execution');
  local.project_code = project; writeFileSync(path.join(dir, 'run.json'), JSON.stringify(local));
  assert.equal((await f.tool('query_local_code', { run, command: 'context', query: 'refund' })).json().error.code, 'code_snapshot_mismatch');
  f.oversize();
  assert.equal((await f.tool('read_code_catalog', {})).json().error.code, 'agent_output_too_large');
});
