import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { remoteMcpTools } from '../dist/remote-mcp-tools.js';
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
