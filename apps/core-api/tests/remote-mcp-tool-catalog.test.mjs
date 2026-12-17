import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { z } from 'zod';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { remoteMcpTools } from '../dist/remote-mcp-tools.js';
import { fingerprintRemoteMcpTools } from '../dist/remote-mcp-release.js';
import { agentWorkspaceActions, AgentToolModuleSchema } from '@team-synergy/contracts';

const origin = 'https://workspace.example.test';
const grant = {
  connectionCode: '00000000000000000001',
  principalCode: '00000000000000000002',
  projectCode: null,
  allowPersonalMemory: false,
  allowTaskWrite: true,
};
const unavailable = () => { throw Error('Account-level tool discovery must not fetch business data'); };
const db = new Proxy({}, { get: unavailable });
const registry = (options, captureEnabled = false, requireTurn = false) =>
  remoteMcpTools(db, { ...grant, ...options }, unavailable, origin, undefined, captureEnabled, undefined, requireTurn);
const grouped = AgentToolModuleSchema.options;
const readTurnTools = ['search_memory', 'read_memory_brief', 'read_memory_sources', 'read_project_material',
  'query_project_wiki_graph', 'recall_experiences', 'propose_experience', 'record_experience_outcome', 'finish_memory_read'];

test('tool revisions preserve the published canonical JSON across scopes, memory modes and ordering', () => {
  for (const options of [
    { allowWorkspaceWrite: true, allowPersonalMemory: true, allowPersonalExperienceWrite: true, allowProjectExperienceWrite: true },
    { allowTaskWrite: false, projectCode: '00000000000000000003', allowPersonalMemory: false, allowProjectExperienceWrite: true },
    { agentCode: '00000000000000000004', allowPersonalMemory: true, allowPersonalExperienceWrite: true },
  ]) {
    for (const strict of [false, true]) {
      const tools = registry(options, true, strict);
      const catalog = tools.map(({ name, description, schema, annotations }) => ({
        name, description, schema: z.toJSONSchema(schema, { io: 'input' }), annotations,
      })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const canonical = JSON.stringify({ catalog, allowPersonalMemory: options.allowPersonalMemory }, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
      const expected = createHash('sha256').update(canonical).digest('hex');
      assert.equal(fingerprintRemoteMcpTools(tools.reverse(), options.allowPersonalMemory), expected);
      assert.notEqual(fingerprintRemoteMcpTools(tools, !options.allowPersonalMemory), expected);
    }
  }
});

test('static MCP schemas are shared but handlers, project requirements and memory scopes stay separate', () => {
  const full = { allowWorkspaceWrite: true, allowPersonalMemory: true, allowPersonalExperienceWrite: true, allowProjectExperienceWrite: true };
  for (const strict of [false, true]) {
    const tools = registry(full, true, strict);
    const other = registry({ ...full, principalCode: '00000000000000000004' }, true, strict);
    for (const [i, tool] of tools.entries()) {
      assert.equal(tool.schema === other[i].schema, true, tool.name);
      assert.notEqual(tool.execute, other[i].execute, tool.name);
    }
    const fixed = registry({ ...full, projectCode: '00000000000000000005', allowPersonalMemory: false }, true, strict);
    for (const name of ['list_tasks', 'get_project_delivery_brief', 'search_memory', 'supplement_task_evidence', 'assign_task_review']) {
      const acceptsOmission = set => set.find(tool => tool.name === name).schema.shape.projectCode.safeParse(undefined).success;
      assert.equal(acceptsOmission(tools), false);
      assert.equal(acceptsOmission(fixed), true);
    }
    for (const name of ['recall_experiences', 'propose_experience', 'record_experience_outcome']) {
      const acceptsPersonal = set => set.find(tool => tool.name === name).schema.shape.scope.safeParse('personal').success;
      assert.equal(acceptsPersonal(tools), true);
      assert.equal(acceptsPersonal(fixed), false);
    }
  }
});

test('all nine remote turn tools advertise flat options and the nested compatibility form', () => {
  const tools = registry({ allowProjectExperienceWrite: true }, true);
  for (const name of readTurnTools) {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool, name);
    for (const field of ['goal', 'receipt', 'gap', 'turn']) assert.ok(tool.schema.shape[field], name + '.' + field);
  }
});

test('strict memory tools reject an omitted top-level goal or finish receipt before touching business data', async () => {
  const tools = registry({ allowPersonalMemory: true, allowProjectExperienceWrite: true, allowWorkspaceWrite: true }, true, true);
  for (const name of readTurnTools) {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool, name);
    assert.equal(tool.schema.shape.goal.safeParse(undefined).success, false, name);
    assert.equal(tool.schema.shape.turn, undefined, name);
    await assert.rejects(tool.execute({ projectCode: '00000000000000000003' }), error => error.code === 'validation_failed' && error.message.includes('goal'));
  }
  const finish = tools.find(tool => tool.name === 'finish_memory_read');
  await assert.rejects(finish.execute({ projectCode: '00000000000000000003', goal: 'context', reason: 'sufficient' }),
    error => error.code === 'validation_failed' && error.message.includes('receipt'));
  for (const name of ['read_memory_document', 'list_personal_memories', 'read_personal_memory']) assert.ok(!tools.some(tool => tool.name === name));
  const listing = tools.find(tool => tool.name === 'list_project_materials');
  assert.ok(listing);
  assert.equal(listing.schema.shape.goal, undefined);
});

test('the MCP SDK rejects strict turn argument errors before invoking the tool callback', async () => {
  const strict = registry({}, true, true);
  let invoked = 0;
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'strict-turn-test', version: '1' });
    for (const tool of strict.filter(item => ['read_memory_brief', 'finish_memory_read'].includes(item.name))) {
      server.registerTool(tool.name, { inputSchema: tool.schema }, async () => {
        invoked++;
        return { content: [{ type: 'text', text: 'accepted' }] };
      });
    }
    return server;
  }, { legacy: 'stateless' });
  async function call(name, args) {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name,
      arguments: { projectCode: '00000000000000000003', ...args } } };
    const reply = await handler.fetch(new Request(origin + '/mcp', { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }));
    return reply.text();
  }
  assert.match(await call('read_memory_brief', { scope: 'project' }), /goal/);
  assert.match(await call('read_memory_brief', { scope: 'project', turn: { goal: 'context' } }), /goal/);
  assert.match(await call('finish_memory_read', { goal: 'context', reason: 'clarify' }), /receipt/);
  assert.equal(invoked, 0);
  assert.match(await call('read_memory_brief', { scope: 'project', goal: 'context' }), /accepted/);
  assert.equal(invoked, 1);
});

test('search_tools is the first available readonly tool and explains all registered modules', async () => {
  const tools = registry();
  const search = tools[0];
  assert.equal(search.name, 'search_tools');
  assert.equal(search.annotations.readOnlyHint, true);
  const result = await search.execute({});
  assert.deepEqual(result.modules.map(item => item.module), grouped.filter(module => tools.some(tool => tool.module === module)));
  assert.ok(result.modules.every(item => item.title && item.description));
  assert.equal(result.modules.reduce((total, item) => total + item.toolCount, 0), tools.length);
  assert.deepEqual(Object.keys(result), ['modules']);
});

test('tool search combines module filtering with Chinese and English keywords', async () => {
  const search = registry()[0];
  const assignments = await search.execute({ module: 'tasks', query: '分派', limit: 1 });
  assert.equal(assignments.tools[0].name, 'assign_task');
  assert.equal(assignments.tools[0].readOnly, false);
  assert.equal(assignments.truncated, true);
  assert.deepEqual(assignments.modules.map(item => item.module), ['tasks']);
  const memory = await search.execute({ query: '记忆', module: 'memory' });
  assert.deepEqual(memory.tools.map(tool => tool.name).sort(), [
    'finish_memory_read', 'read_memory_brief', 'read_memory_document', 'read_memory_sources', 'recall_experiences', 'search_memory',
  ]);
  assert.ok(memory.tools.every(item => item.module === 'memory' && item.readOnly));
  const status = await search.execute({ module: 'tasks', query: 'task status' });
  assert.ok(status.tools.some(item => item.name === 'get_task'));
  const exact = await search.execute({ query: 'grep_project_materials', limit: 1 });
  assert.equal(exact.tools[0].name, 'grep_project_materials');
  assert.deepEqual(Object.keys(exact.tools[0]), ['name', 'module', 'description', 'readOnly']);
  const missing = await search.execute({ query: 'unregistered-service' });
  assert.deepEqual(missing.tools, []);
  assert.equal(missing.total, 0);
  assert.ok(missing.modules.length > 0);
});

test('a readonly grant can only discover the tools its Connector registers', async () => {
  const tools = registry({ allowTaskWrite: false });
  const search = tools[0];
  const results = await search.execute({ module: 'tasks' });
  assert.ok(results.tools.some(item => item.name === 'list_tasks'));
  assert.ok(results.tools.every(item => item.readOnly && tools.some(active => active.name === item.name)));
  assert.deepEqual((await search.execute({ query: 'create_task_draft' })).tools, []);
  const skill = await search.execute({ module: 'projects', query: 'read_connector_skill' });
  assert.equal(skill.tools[0].name, 'read_connector_skill');
  assert.equal(skill.tools[0].readOnly, true);
  await assert.rejects(search.execute({ limit: 21 }), { code: 'validation_failed' });
  await assert.rejects(search.execute({ module: 'unavailable' }), { code: 'validation_failed' });
});

test('search_tools pages a large module and returns the effective input schema only for an exact tool', async () => {
  const tools = registry({ allowWorkspaceWrite: true });
  const search = input => tools[0].execute(input);
  const module = 'requirements';
  const expected = tools.filter(tool => tool.module === module);
  const first = await search({ module, limit: 20 });
  assert.ok(first.truncated && first.total > 20);
  assert.equal(first.nextOffset, 20);
  const last = await search({ module, offset: first.nextOffset, limit: 20 });
  assert.equal(last.nextOffset, null);
  assert.equal(last.truncated, false);
  assert.deepEqual([...first.tools, ...last.tools].map(tool => tool.name), expected.map(tool => tool.name));
  const reads = await search({ module, access: 'read', limit: 20 });
  assert.equal(reads.modules[0].toolCount, reads.total);
  assert.deepEqual(reads.tools.map(tool => tool.name), expected.filter(tool => tool.annotations.readOnlyHint).map(tool => tool.name));
  const writes = await search({ module, access: 'write', limit: 20 });
  assert.ok(writes.tools.length && writes.tools.every(item => !item.readOnly && !item.inputSchema));
  assert.equal(writes.total + reads.total, expected.length);
  const input = { query: 'create_requirement', includeSchema: true };
  assert.deepEqual((await search({ ...input, access: 'read' })).tools, []);
  const exact = await search(input);
  assert.equal(exact.total, 1);
  const definition = tools.find(tool => tool.name === input.query);
  assert.deepEqual(exact.tools[0].inputSchema, definition.schema.toJSONSchema({ io: 'input' }));
  assert.ok(exact.tools[0].inputSchema.required.includes('projectCode'));
  assert.deepEqual((await registry({ allowWorkspaceWrite: false })[0].execute(input)).tools, []);
  for (const invalid of [{ offset: -1 }, { offset: 1.5 }, { access: 'owner' }, { includeSchema: true }, { query: '需求', includeSchema: true }]) {
    await assert.rejects(search(invalid), { code: 'validation_failed' });
  }
});

test('Connector module guidance tracks live read-only, strict memory and registered Agent tools', async () => {
  for (const tools of [registry({ allowTaskWrite: false }, false, true), registry({ agentCode: '00000000000000000005' })]) {
    const skill = tools.find(tool => tool.name === 'read_connector_skill');
    const index = await skill.execute({});
    for (const module of grouped) {
      const expected = tools.filter(tool => tool.module === module).map(tool => tool.name).sort();
      const { markdown, path } = await skill.execute({ module });
      if (expected.includes('get_task') || expected.includes('list_project_defects')) {
        for (const term of ['summary_only', 'next_cursor', 'content_cursor', 'content_json', 'agent_content_changed']) {
          assert.ok(markdown.includes(term), module + ' missing ' + term);
        }
      }
      if (expected.includes('list_project_agents')) assert.match(markdown, /agentCode[\s\S]*next_cursor/);
      if (expected.includes('poll_agent_inbox')) assert.match(markdown, /recover_open[\s\S]*a2a_task_code/);
      const row = index.markdown.split('\n').find(line => line.includes(`](${path})`));
      assert.ok(row, path);
      assert.equal(row.includes('当前范围没有可用工具'), !expected.length, module);
      const headings = [...markdown.matchAll(/^## `([a-z_]+)`$/gm)].map(match => match[1]).sort();
      assert.deepEqual(headings, expected, module);
    }
  }
});

test('bundled guidance keeps workflow pagination and evidence discovery visible without exposing hidden writes', async () => {
  for (const allowTaskWrite of [false, true]) {
    const tools = registry({ agentCode: '00000000000000000005', allowTaskWrite });
    const skill = tools.find(tool => tool.name === 'read_connector_skill');
    const tasks = (await skill.execute({ module: 'tasks' })).markdown;
    const projects = (await skill.execute({ module: 'projects' })).markdown;
    for (const document of [tasks, projects]) assert.ok(Buffer.byteLength(document) < 8192);
    for (const term of ['projectSelection', 'optional', 'collaboration.privateChat', 'collaboration.directory', 'list_project_agents']) {
      assert.ok(projects.includes(term), 'missing ' + term);
    }
    const workflow = tasks.split(/^## /m).find(section => section.startsWith('`get_task_workflow`'));
    for (const term of ['partial', 'content_cursor', 'review_reason', 'review_evidence_code', 'review_acceptance_refs', 'review_report_uri', 'HTTPS']) {
      assert.ok(workflow?.includes(term), 'missing ' + term);
    }
    if (allowTaskWrite) {
      assert.doesNotMatch(tasks, /1–30 条/);
      assert.match(tasks, /finish_task_review[\s\S]*needs_evidence[\s\S]*can_return_review[\s\S]*return/);
    } else assert.doesNotMatch(tasks, /finish_task_review|supplement_task_evidence/);
  }
});

test('assign_task_review is a potentially interrupting task write and validates reviewer and confirmation strictly', async () => {
  const name = 'assign_task_review';
  const writable = registry({});
  const tool = writable.find(tool => tool.name === name);
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false });
  const input = { projectCode: '1'.repeat(20), task_code: '2'.repeat(20), reviewer_principal_code: '3'.repeat(20), base_snapshot: 10 };
  assert.equal(tool.schema.safeParse(input).success, true);
  assert.equal(tool.schema.safeParse({ ...input, reason: 'Changing shifts', confirm_active: true }).success, true);
  for (const invalid of [{ reviewer_principal_code: 'invalid' }, { reason: ' ' }, { confirm_active: 'true' }, { base_snapshot: -1 },
    { reviewer_principal_code: undefined }, { action: 'start_review' }, { reviewer_code: '4'.repeat(20) }]) {
    await assert.rejects(tool.execute({ ...input, ...invalid }), { code: 'validation_failed' });
  }
  const readOnly = registry({ allowWorkspaceWrite: true, allowTaskWrite: false });
  assert.ok(!readOnly.some(entry => entry.name === name));
  const guide = async tools => (await tools.find(entry => entry.name === 'read_connector_skill').execute({ module: 'tasks' })).markdown;
  assert.ok(!(await guide(readOnly)).includes(name));
  assert.match(await guide(writable), /assign_task_review[\s\S]+reviewer_principal_code[\s\S]+confirm_active/);
});

test('supplement_task_evidence only accepts evidence for a pinned submission under tasks:write', async () => {
  const name = 'supplement_task_evidence';
  const readOnly = registry({ allowTaskWrite: false, allowWorkspaceWrite: true });
  assert.ok(!readOnly.some(tool => tool.name === name));
  const guide = readOnly.find(tool => tool.name === 'read_connector_skill');
  assert.ok(!(await guide.execute({ module: 'tasks' })).markdown.includes(name));
  const tools = registry({});
  const tool = tools.find(tool => tool.name === name);
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  const input = { projectCode: '1'.repeat(20), task_code: '2'.repeat(20), submission_code: '3'.repeat(20),
    base_snapshot: 10, acceptance_refs: ['AC-1'], summary: 'Log QA-42 confirms the result' };
  assert.equal(tool.schema.safeParse(input).success, true);
  for (const invalid of [{ summary: ' ' }, { acceptance_refs: [] }, { base_snapshot: -1 }, { submission_code: undefined },
    { artifact_uri: 'https://example.test/commit' }, { content_hash: 'a'.repeat(40) }, { author_principal_code: '4'.repeat(20) }]) {
    await assert.rejects(tool.execute({ ...input, ...invalid }), { code: 'validation_failed' });
  }
  const writable = tools.find(tool => tool.name === 'read_connector_skill');
  assert.match((await writable.execute({ module: 'tasks' })).markdown, /supplement_task_evidence[\s\S]+needs_evidence/);
});

test('tool search keeps Chinese compounds together and finds the corresponding bilingual actions', async () => {
  const search = registry({ agentCode: '00000000000000000005' })[0];
  for (const [query, name] of [
    ['Agent 收件箱', 'poll_agent_inbox'], ['未读消息', 'poll_agent_inbox'], ['agent inbox', 'poll_agent_inbox'],
    ['发送消息', 'send_agent_message'], ['委派任务', 'send_agent_message'], ['回复', 'reply_agent_task'],
    ['项目待办', 'get_project_delivery_brief'], ['my work', 'get_project_delivery_brief'],
    ['补证', 'supplement_task_evidence'], ['补充证据', 'supplement_task_evidence'], ['supplement evidence', 'supplement_task_evidence'],
    ['指派验收', 'assign_task_review'], ['改派验收', 'assign_task_review'], ['assign review', 'assign_task_review'],
    ['退回修改', 'finish_task_review'],
    ['知识图谱', 'query_project_wiki_graph'], ['wiki graph', 'query_project_wiki_graph'],
  ]) {
    assert.equal((await search.execute({ query, limit: 1 })).tools[0]?.name, name, query);
  }
});

test('registered agent discovery understands the workspace vocabulary without matching plugins or neighboring actions', async () => {
  const catalog = registry({ agentCode: '00000000000000000005', credentialKind: 'grant', allowWorkspaceWrite: true });
  const search = async (query, filters = {}) => (await catalog[0].execute({ query, ...filters })).tools.map(tool => tool.name);
  const collaboration = ['list_project_agents', 'send_agent_message', 'poll_agent_inbox', 'reply_agent_task', 'agent_collaboration'];
  assert.deepEqual(await search('分身'), collaboration);
  assert.deepEqual(await search('项目分身'), ['list_project_agents']);
  assert.deepEqual(await search('分身', { access: 'read' }), ['list_project_agents']);
  assert.deepEqual(await search('分身', { module: 'tasks', access: 'write' }), collaboration.slice(1));
  for (const [name, queries] of [
    ['list_project_agents', ['项目分身', '查看项目分身', '分身列表', 'project agents']],
    ['poll_agent_inbox', ['分身收件箱', '查看收件箱', '查看分身收件箱', 'check inbox', 'read inbox', 'unread messages']],
    ['reply_agent_task', ['回复消息', '分身回复消息', 'reply message', 'reply to messages']],
    ['send_agent_message', ['分身发送消息', 'send message']],
    ['get_project_delivery_brief', ['我的任务', 'my tasks', 'My Task', 'my assignments', '我的工作']],
  ]) {
    for (const query of queries) {
      const names = await search(query);
      assert.equal(names[0], name, query);
      assert.ok(names.every(item => catalog.some(tool => tool.name === item)), query);
    }
  }
  for (const query of ['查看收件箱', '分身收件箱', '回复消息']) {
    assert.deepEqual(await search(query, { access: 'read' }), [], query);
  }
  for (const query of ['查看任务', 'read tasks', 'check task status', '查看项目分身']) {
    assert.ok(!(await search(query)).includes('poll_agent_inbox'), query);
  }
  assert.deepEqual(await search('my tasks', { access: 'write' }), []);
  assert.deepEqual(await search('my tasks analytics'), []);
  assert.deepEqual(await search('my_tasks'), [], 'exact tool names must not fall back to intent matching');
});

test('project session commands and documentation are scoped to interactive registered Agent credentials', async () => {
  const name = 'agent_collaboration', projectCode = 'P'.repeat(20), agentCode = 'A'.repeat(20);
  const agent = { agentCode, credentialKind: 'grant', allowTaskWrite: false };
  const catalog = registry(agent);
  const tool = catalog.find(item => item.name === name);
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  for (const query of ['分身协作会话', 'session lead', '移交负责人', '圆桌会议', '多人提问', 'roundtable', 'roundtable session', name]) {
    const result = await catalog[0].execute({ query, module: 'tasks' });
    assert.equal(result.tools[0]?.name, name, query);
  }
  const guide = tools => tools.find(item => item.name === 'read_connector_skill')?.execute({ module: 'tasks' });
  assert.match((await guide(catalog)).markdown, /agent_collaboration[\s\S]*lead_revision/);
  const command = { action: 'start', title: 'Integration', member_agent_codes: ['B'.repeat(20)], idempotency_key: 'start-1' };
  assert.ok(tool.schema.safeParse({ projectCode, command }).success);
  for (const read of [{ action: 'options' }, { action: 'list' }, { action: 'get', collaboration_code: agentCode }]) {
    assert.ok(tool.schema.safeParse({ projectCode, command: { ...read, offset: 3 } }).success);
    assert.ok(!tool.schema.safeParse({ projectCode, command: { ...read, offset: -1 } }).success);
  }
  assert.ok(registry({ ...agent, projectCode, credentialKind: 'derived' }).find(item => item.name === name).schema.safeParse({ command }).success);
  for (const input of [
    { command }, { projectCode, command: { ...command, offset: 1 } },
    { projectCode, command, actor_agent_code: agentCode }, { projectCode, command, visibility: 'private' },
    { projectCode, command: { ...command, initiator_agent_code: agentCode } },
    { projectCode, command: { action: 'accept', collaboration_code: agentCode, assignment_code: agentCode,
      lead_revision: 1, idempotency_key: 'accept-1' } },
  ]) await assert.rejects(tool.execute(input), { code: 'validation_failed' });
  for (const scope of [{}, { agentCode }, { ...agent, credentialKind: 'inbound' }, { ...agent, backgroundExecutor: true },
    { ...agent, credentialKind: 'derived', managedScope: { read_only: true } }]) {
    const tools = registry(scope);
    assert.ok(!tools.some(tool => tool.name === name));
    assert.ok(!(await guide(tools))?.markdown.includes(name));
  }
});

test('ordinary account search does not advertise agent collaboration via aliases or count hidden tools', async () => {
  const catalog = registry({ allowWorkspaceWrite: true });
  assert.ok(catalog.some(tool => tool.name === 'list_agent_plugins'));
  for (const query of ['分身', '项目分身', '分身收件箱', '查看收件箱', '回复消息', 'reply to messages', 'check inbox']) {
    const result = await catalog[0].execute({ query });
    assert.deepEqual(result.tools, [], query);
    assert.equal(result.total, 0);
    assert.equal(result.nextOffset, null);
    assert.equal(result.modules.reduce((sum, module) => sum + module.toolCount, 0), catalog.length);
  }
});

test('the Connector skill index and module references cover every registered tool', async () => {
  const tools = registry({ allowWorkspaceWrite: true, allowPersonalMemory: true,
    allowPersonalExperienceWrite: true, allowProjectExperienceWrite: true }, true);
  const skill = tools.find(tool => tool.name === 'read_connector_skill');
  assert.equal(skill.annotations.readOnlyHint, true);
  const index = await skill.execute({});
  assert.equal(index.path, 'SKILL.md');
  for (const module of grouped) {
    const reference = await skill.execute({ module });
    assert.equal(reference.path, `references/${module}.md`);
    assert.ok(index.markdown.includes(`](${reference.path})`));
    const headings = [...reference.markdown.matchAll(/^## `([a-z_]+)`$/gm)].map(match => match[1]).sort();
    assert.deepEqual(headings, tools.filter(tool => tool.module === module).map(tool => tool.name).sort(), module);
  }
  await assert.rejects(skill.execute({ module: 'unavailable' }), { code: 'validation_failed' });
});

test('workspace permissions control team tools and new writes independently from tasks:write', async () => {
  const previous = registry();
  const workspace = registry({ allowTaskWrite: false, allowWorkspaceWrite: true });
  const pinned = registry({ allowWorkspaceWrite: true, projectCode: '00000000000000000003' });
  assert.ok(previous.some(tool => tool.name === 'create_task_draft'));
  assert.ok(!previous.some(tool => tool.name === 'list_teams' || tool.name === 'create_team' || tool.name === 'create_project'));
  assert.ok(!previous.some(tool => tool.name === 'preview_project_access_policy'));
  assert.ok(workspace.some(tool => tool.name === 'create_team'));
  assert.ok(workspace.some(tool => tool.name === 'preview_project_access_policy'));
  assert.ok(!workspace.some(tool => tool.name === 'create_task_draft'));
  assert.ok(!pinned.some(tool => tool.name === 'create_team' || tool.name === 'create_project'));
  const names = workspace.map(tool => tool.name);
  assert.equal(new Set(names).size, names.length);
  const result = await workspace[0].execute({ module: 'teams', query: '创建团队' });
  assert.ok(result.tools.some(tool => tool.name === 'create_team'));
  assert.equal(new Set(agentWorkspaceActions.map(action => action.name)).size, agentWorkspaceActions.length);
});

test('a completed workspace write returns a compact success when revision history exceeds the response cap', async () => {
  const project_code = '00000000000000000003';
  const tools = remoteMcpTools(db, { ...grant, allowWorkspaceWrite: true }, unavailable, origin, async () => ({
    ok: true, data: { project_code, current_revision: 9, history: '旧'.repeat(50_000) },
  }));
  const write = await tools.find(tool => tool.name === 'update_project').execute({ projectCode: project_code, name: 'Updated' });
  assert.deepEqual(write, {
    applied: true, resultOmitted: true, project_code, current_revision: 9,
    nextStep: '已保存。请读取目标对象或查看最新修订，无需重复提交。',
  });
  await assert.rejects(tools.find(tool => tool.name === 'get_project').execute({ projectCode: project_code }), { code: 'agent_output_too_large' });
});

test('task MCP draft, submit, supplement and review accept the same complete set of criterion IDs', () => {
  const tools = registry({});
  const projectCode = '1'.repeat(20);
  const task = { projectCode, task_code: '2'.repeat(20), base_snapshot: 1 };
  const pinned = { ...task, submission_code: '3'.repeat(20), summary: 'Checked all entries' };
  const acceptance = Array.from({ length: 101 }, (_, i) => ({ id: i === 0 ? 'A,B' : 'x'.repeat(101) + i, text: 'Check' }));
  const acceptance_refs = acceptance.map(item => item.id);
  const draft = { projectCode, feature_code: '4'.repeat(20), title: 'Import', idempotency_key: 'import-1', acceptance };
  const schema = name => tools.find(tool => tool.name === name).schema;
  for (const [name, input] of [
    ['create_task_draft', draft],
    ['submit_task_evidence', { ...task, run_code: '5'.repeat(20),
      artifact: { kind: 'commit', uri: 'https://example.test/commit', content_hash: 'a'.repeat(40) },
      evidence: { result: 'pass', acceptance_refs, summary: 'Self-test passed' } }],
    ['supplement_task_evidence', { ...pinned, acceptance_refs }],
    ['finish_task_review', { ...pinned, result: 'pass', acceptance_refs }],
  ]) {
    const tool = schema(name);
    assert.equal(tool.safeParse(input).success, true, name);
    const definition = z.toJSONSchema(tool, { io: 'input' });
    const target = name === 'submit_task_evidence' ? definition.properties.evidence : definition;
    assert.ok(target.required.includes(name === 'create_task_draft' ? 'acceptance' : 'acceptance_refs'), name);
  }
  for (const invalid of [[], [{ ...acceptance[0], extra: 'unexpected' }], [acceptance[0], { id: ' A,B ', text: 'Duplicate' }]]) {
    assert.equal(schema('create_task_draft').safeParse({ ...draft, acceptance: invalid }).success, false);
  }
});
