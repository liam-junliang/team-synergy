import { DomainError } from '@team-synergy/domain';
import { MemoryDocumentReadInput, MemoryEvidenceNeeds, MemoryReadTurnAction, MemoryReadTurnInput, MemoryReadTurnOptions, MemoryReadTurnToolOptions, memoryTurnGuidance, normalizeMemoryReadTurnToolInput, PublicCodeSchema, strictMemoryTurnGuidance,
  ListLocalAgentProjectsInput, PersonalMemoryApplicableCursor, SearchLocalAgentToolsInput, searchAgentTools, type AgentToolModule, type MemoryReadTurnActionType } from '@team-synergy/contracts';
import { z } from 'zod';
import { personalMemoryContext, projectRetrievalPolicy, readMemoryBrief, readMemoryDocument, searchMemory, valueOf, type MemoryContext } from './memory.js';
import { applicablePersonalMemory, missingMemoryRoute } from './memory-personal.js';
import { MemoryContextReceipts, type MemorySourceScope } from './memory-context.js';
import { createMemoryWorkingContextStore } from './memory-working-context.js';
import { AgentToolInputError, agentCapabilityDefinitions, agentRequiresMemoryTurn, assertRequiredMemoryTurn, executeAgentCapability, hasAgentCapability,
  platformSkillDefinitions, hasPlatformSkillCapability, executePlatformSkillCapability, type AgentToolOptions } from './agent-capabilities.js';
import { createAgentConnection } from './agent-connection.js';
import { readAuthConfig, readInteractiveAuthConfig } from './auth-store.js';
import { MemoryTaskTurn, type RunToolMemoryTurn } from './memory-task.js';
import { collaborationDefinitions, createCollaborationSession, validateCollaborationOptions } from './collaboration-session.js';
import { optionalAgent, selectedAgent, type SelectedAgent } from './agent-persona.js';
import { instanceHealth, instanceOptions, instanceReport, type ConnectionIssue } from './agent-instance.js';
import { startCodexWake } from './codex-wake.js';
import { personaTools } from './agent-persona-tools.js';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const receiptSchema = { type: 'string', minLength: 1, maxLength: 64 };
const resources = [
  {
    uri: 'tsp-memory://project/brief', name: 'project_brief', title: '项目讨论与已确认决定',
    description: '查看当前项目近期的讨论和已确认决定。用 state 区分 discussed（讨论中）与 confirmed（已采纳），用 source 引用原记录。落实情况需另查执行证据。',
    mimeType: 'application/json',
  },
  {
    uri: 'tsp-memory://personal/preferences', name: 'personal_preferences', title: '我的工作习惯和偏好',
    description: '查看适用于当前项目的本人偏好。简报请引用 source。未选项目或项目记忆暂停时返回有效偏好列表，请引用 revisionSource。需要下一页时将 nextCursor 传给 list_personal_memories 的 cursor。操作仍需本次授权。',
    mimeType: 'application/json',
  },
] as const;
const search = {
  name: 'search_memory',
  description: '给定编号、错误码、路径或特定主题时先搜索，公共业务选 project，个人问题只发到 personal。可选传 1 至 4 个 alternates 同义或中英文改写词参与多路融合检索。一般近期项目背景用 read_memory_brief；已有足够依据时不要同题再读简报。未开启 turn 时可沿用最新 context_receipt 自动核对变化。缺原文或需逐字引用才用 read_memory_source。新聊天或压缩后无宿主管理时省略回执。偏好不授予执行权限。',
  inputSchema: { type: 'object', properties: {
    query: { type: 'string', minLength: 1, maxLength: 256 },
    alternates: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 128 } },
    scope: { type: 'string', enum: ['project', 'personal'] },
    dateFrom: { type: 'string', format: 'date-time' },
    dateTo: { type: 'string', format: 'date-time' },
    budgetChars: { type: 'integer', minimum: 800, maximum: 24000 },
    context_receipt: receiptSchema,
  }, required: ['query'], additionalProperties: false },
  annotations: { readOnlyHint: true },
};
const brief = {
  name: 'read_memory_brief',
  description: '一般近期背景或决定先读简报，project=项目讨论与决定，personal=本人记录。已有足够依据就作答，不要同题同时搜索；明确编号或特定主题优先 search_memory。未开启 turn 时可沿用最新 context_receipt 自动核对状态与原文变化。新聊天或压缩后无宿主管理时省略回执。恢复的历史来源须按原state与修订理解，不代表当前共识。',
  inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: ['project', 'personal'] }, context_receipt: receiptSchema }, required: ['scope'], additionalProperties: false },
  annotations: { readOnlyHint: true },
};
const sourceTool = {
  name: 'read_memory_source',
  description: '按 source 核对当前可见来源。读取轮次中会展开项目资料原文首页，用 read_project_material 继续分页。旧客户端独立读取资料时会收到目录卡，可按 locator 展开；旧 project_document 用 read_memory_document 分页。',
  inputSchema: { type: 'object', properties: { source: { type: 'string', minLength: 1, maxLength: 64 },
    scope: { type: 'string', enum: ['project', 'personal'], description: '限定该来源的查询范围。轮次读取必须指定。' },
    context_receipt: receiptSchema }, required: ['source'], additionalProperties: false },
  annotations: { readOnlyHint: true },
};
const { properties: turnFields } = z.toJSONSchema(MemoryReadTurnToolOptions, { io: 'input' });
const { turn: _nestedTurn, ...strictTurnFields } = turnFields ?? {};
const { $schema: _finishDialect, ...finishTurnFields } = z.toJSONSchema(MemoryReadTurnOptions.required({ receipt: true }), { io: 'input' });
const finishTurn = {
  name: 'finish_memory_read',
  description: '结束已开启的轮次。传顶层 goal、最新 receipt 和 reason。依据足够时 reason 用 sufficient，需澄清时用 clarify，可用 gap 说明缺口。也接受把 goal、receipt、gap 放进 turn。',
  inputSchema: { type: 'object', properties: {
    ...turnFields,
    reason: { type: 'string', enum: ['sufficient', 'clarify'] },
    turn: finishTurnFields,
  }, required: ['reason'], oneOf: [
    { required: ['goal', 'receipt'], not: { required: ['turn'] } },
    { required: ['turn'], not: { anyOf: ['goal', 'receipt', 'gap', 'needs'].map(key => ({ required: [key] })) } },
  ], additionalProperties: false },
  // Closing a read cursor only updates the session's bookkeeping, just like a paged read.
  annotations: { readOnlyHint: true, destructiveHint: false },
};
const turnKinds: ReadonlyMap<string, MemoryReadTurnActionType['kind']> = new Map([
  [search.name, 'search'], [brief.name, 'brief'], [sourceTool.name, 'source'],
  ['read_project_material', 'material'], ['query_project_wiki_graph', 'wiki_graph'], ['recall_experiences', 'experiences'], [finishTurn.name, 'finish'],
]);

function parseReadTurn(kind: MemoryReadTurnActionType['kind'], args: Record<string, unknown>, managedTask: boolean) {
  const normalized = normalizeMemoryReadTurnToolInput(args);
  if (!normalized.ok) throw new AgentToolInputError(normalized.error);
  const { turn, args: fields } = normalized;
  if (kind === 'finish' && (!turn || (!managedTask && !turn.receipt))) {
    throw new AgentToolInputError(managedTask ? '结束单题轮次需要 goal。' : '结束轮次需要 goal 和当前 receipt。');
  }
  if (!turn) return;
  if (Object.hasOwn(fields, 'context_receipt') || Object.hasOwn(fields, 'kind')) {
    throw new AgentToolInputError('读取轮次使用 receipt，不能与 context_receipt 或自定义 kind 一起传。');
  }
  let action: Record<string, unknown> = { ...fields, kind };
  if (kind === 'material') {
    const { sourceCitation, ...range } = fields;
    if (Object.hasOwn(range, 'source')) throw new AgentToolInputError('读取资料轮次需传 sourceCitation。');
    action = { ...range, kind, source: sourceCitation };
  }
  if (managedTask && kind === 'finish' && !turn.receipt) {
    const parsed = MemoryReadTurnAction.safeParse(action);
    if (!parsed.success) throw new AgentToolInputError('结束单题轮次需要 reason 为 sufficient 或 clarify。');
    return { ...turn, action: parsed.data };
  }
  const input = MemoryReadTurnInput.safeParse({ ...turn, action });
  if (!input.success) throw new AgentToolInputError(`读取轮次的 ${kind} 参数无效。${input.error.issues.map(issue => `${issue.path.join('.') || 'arguments'} ${issue.message}`).join('。')}`);
  return input.data;
}
const documentTool = {
  name: 'read_memory_document',
  description: '兼容旧原生项目文档的分页原文读取，每次最多8000字符。新 project_material 及需求/架构/测试资料统一用 read_project_material。沿用 range.nextOffset；query与offset二选一。文档记载不代表已确认或已落实，来源过期应重查。',
  inputSchema: { type: 'object', properties: {
    source: { type: 'string', minLength: 20, maxLength: 20 }, offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 2, maximum: 8000 }, query: { type: 'string', minLength: 1, maxLength: 256 },
    occurrence: { type: 'string', enum: ['first', 'last'] },
  }, required: ['source'], additionalProperties: false },
  annotations: { readOnlyHint: true },
};
const personalListInput = z.object({ status: z.literal('active').optional(), cursor: PersonalMemoryApplicableCursor.optional() }).strict();
const personalReadInput = z.object({ source: PublicCodeSchema }).strict();
const personalListTool = {
  name: 'list_personal_memories',
  description: '查看本人有效偏好及同步状态。未选项目时仅返回账号通用偏好。truncated 为 true 时，在同一项目将 nextCursor 原样传给 cursor 继续读取。不返回历史和已撤回正文。引用已核验的 revisionSource，source 仅用于管理。',
  inputSchema: z.toJSONSchema(personalListInput, { io: 'input' }),
  annotations: { readOnlyHint: true },
};
const personalReadTool = {
  name: 'read_personal_memory',
  description: '只读查看本人偏好的当前有效修订、来源与同步状态。账号通用偏好无需选择项目，项目限定偏好必须有匹配项目上下文。不返回历史和已撤回正文。revisionSource已向平台核对当前有效性，可按该字段引用；source仅是稳定管理ID。',
  inputSchema: z.toJSONSchema(personalReadInput, { io: 'input' }),
  annotations: { readOnlyHint: true },
};
const strictModeHidden = new Set([documentTool.name, personalListTool.name, personalReadTool.name]);
const strictDescriptions: Record<MemoryReadTurnActionType['kind'], string> = {
  search: '按编号、错误码或主题搜索。返回候选证据与来源。请传 scope 和本次用途 goal。',
  brief: '读取近期项目背景或本人偏好。选择 scope=project 或 scope=personal，并传 goal。',
  source: '展开检索返回的来源。把证据条目的 source 原样放入 source，传对应 scope、goal 和最新 receipt。',
  material: '按精确修订 sourceCitation 展开当前项目资料正文。offset/limit 按 UTF-16 字符计。继续时复制最新 receipt。',
  wiki_graph: '查询项目资料与共享记忆的 1~2 跳 Wiki 关联图谱。传 path、sourceCitation、nodeKey 或 query 定位锚点，并传 goal 和最新 receipt。',
  experiences: '按系统、版本和症状查适用经验。按项目或个人选择 scope，使用 goal 和本轮最新 receipt。',
  finish: '结束已有轮次。复制最新 receipt、沿用 goal，依据充分用 reason=sufficient，仍须澄清用 reason=clarify。',
};
const taskDescriptions: Record<MemoryReadTurnActionType['kind'], string> = {
  search: '按错误码、编号或主题搜索候选证据。拿到定位卡后，按需展开条目的 source；该任务的轮次回执由宿主续接。',
  brief: '读取近期项目背景（scope=project）或本人格式和偏好（scope=personal）。沿用本题 goal。',
  source: '展开证据原文。把搜索结果中的 source 完整复制到本工具的 source，沿用本题 goal 和该来源 scope。',
  material: '按精确修订 sourceCitation 展开当前项目资料正文。offset/limit 按 UTF-16 字符计，沿用本题 goal。',
  wiki_graph: '查询项目资料与共享记忆的 1~2 跳 Wiki 关联图谱。传 path、sourceCitation、nodeKey 或 query 定位锚点，沿用本题 goal。',
  experiences: '按系统、版本和症状查适用经验，传 scope 和本题 goal。',
  finish: '结束本题的取证。传本题 goal 和 reason，依据充分选 sufficient，需要澄清时选 clarify。',
};

function strictReadSchema(kind: MemoryReadTurnActionType['kind'], input: { properties?: Record<string, unknown>; required?: string[] }, managedTask: boolean) {
  const { context_receipt: _oldReceipt, turn: _turn, receipt: _receipt, needs: _needs, ...fields } = input.properties ?? {};
  const { sourceCitation, offset, limit } = fields;
  const properties = kind === 'material' ? { sourceCitation, offset, limit } : fields;
  const required = kind === 'material' ? ['sourceCitation'] : [...(input.required ?? [])];
  if (kind === 'search' || kind === 'source') required.push('scope');
  if (kind === 'finish' && !managedTask) required.push('receipt');
  const { receipt, needs, ...options } = strictTurnFields;
  return { type: 'object', properties: { ...properties, ...options, ...(!managedTask ? { receipt, needs } : {}) },
    required: [...required, 'goal'], additionalProperties: false };
}

const connectionTools = [
  { name: 'search_tools', description: '查看当前本机连接的工具。空参数列出模块，按 module、query 或 access 筛选。用完整工具名和 includeSchema 查输入定义。实际操作仍需账号及项目授权。',
    inputSchema: z.toJSONSchema(SearchLocalAgentToolsInput, { io: 'input' }), annotations: { readOnlyHint: true } },
  { name: 'get_connection_context', description: '查看当前平台登录和默认项目；不需要工作区绑定。未登录时返回登录指引。项目未选时先 list_projects，再在项目工具参数中明确传 projectCode，不能自动选择第一个项目或在宿主安装目录写入绑定。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'list_projects', description: '按名称、编号或团队查找当前账号可访问的启用项目，传 offset 和 limit 翻页。结合操作者意图选择项目，把返回的 projectCode 传给资料、记忆和代码工具。不修改本机绑定，不自动选项目。',
    inputSchema: z.toJSONSchema(ListLocalAgentProjectsInput, { io: 'input' }), annotations: { readOnlyHint: true } },
];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const memoryScopes = ['project', 'personal'] as const;
function scopedRow(value: unknown): value is Record<string, unknown> & { scope: MemorySourceScope } {
  return record(value) && (value.scope === 'project' || value.scope === 'personal');
}

export function listAgentTools(options: AgentToolOptions = {}, managedTask = false) {
  const fixed = options.lockProject && options.projectCode;
  const strict = agentRequiresMemoryTurn(options);
  return [...connectionTools, ...platformSkillDefinitions, ...[search, brief, sourceTool, finishTurn, documentTool, personalListTool, personalReadTool,
    ...agentCapabilityDefinitions(options, managedTask)].filter(tool => !strict || !strictModeHidden.has(tool.name)).map(tool => {
    const kind = turnKinds.get(tool.name);
    const schema = strict && kind ? strictReadSchema(kind, tool.inputSchema, managedTask) : tool.inputSchema;
    const description = strict && kind ? (managedTask ? taskDescriptions : strictDescriptions)[kind] : tool.description
      + (kind === 'material' ? ' 轮次读取支持精确修订 sourceCitation 和 UTF-16 字符 offset/limit。'
        : kind === 'search' || kind === 'source' ? ' 轮次读取须明确 scope。' : '');
    return { ...tool,
      description: description + (fixed ? ' 此连接已固定项目，直接省略 projectCode。' : [personalListTool.name, personalReadTool.name].includes(tool.name)
        ? ' 可选 projectCode 限定项目；无需为账号通用偏好查找或绑定项目。'
        : ' 可显式传 projectCode；省略时采用启动 --project 或有效工作区绑定，未选择项目时先 list_projects。'),
      inputSchema: { ...schema, properties: { ...schema.properties,
        ...(!strict && kind && kind !== 'finish' ? turnFields : {}),
        ...(strict && fixed && kind ? {} : { projectCode: { ...z.toJSONSchema(PublicCodeSchema), description: fixed
          ? '省略或使用此连接固定的项目编号。' : '本次调用的准确项目编号；不改变连接的默认项目或本机绑定。' } }),
      } },
    };
  })];
}

function localToolModule(name: string): AgentToolModule {
  if (name === 'agent_collaboration') return 'tasks';
  if (name.includes('memory') || name.includes('memories') || name.includes('experience') ||
      name.includes('agent_work') || name === 'record_agent_checkpoint') return 'memory';
  if (name.includes('skill')) return 'skills';
  if (name.includes('material') || name.includes('wiki_graph')) return 'materials';
  if (name.split('_').includes('code')) return 'code';
  return 'projects';
}

export function localAgentCatalog(options: AgentToolOptions = {}, managedTask = false) {
  return listAgentTools(options, managedTask).map(tool => ({ ...tool, module: localToolModule(tool.name) }));
}

/** Both CLI and MCP call this session. Identity and working-context receipts are transport independent. */
export function createAgentToolSession(options: AgentToolOptions = {}, task?: MemoryTaskTurn, readProfile = readInteractiveAuthConfig,
  extraCatalog: Parameters<typeof searchAgentTools>[0] = [], selected?: SelectedAgent) {
  const connection = createAgentConnection(options, readProfile);
  const strict = agentRequiresMemoryTurn(options);
  const receipts = new MemoryContextReceipts();
  const workingStores = new Map<string, ReturnType<typeof createMemoryWorkingContextStore>>();
  const activeEpochs = new Map<string, string>();
  const returnFull = process.env.TSP_MEMORY_CONTEXT_MODE === 'full';
  function workingFor(context: MemoryContext) {
    const session = process.env.TSP_MEMORY_SESSION;
    if (session === undefined) return;
    let store = workingStores.get(context.owner);
    if (!store) { store = createMemoryWorkingContextStore(context.owner, session); workingStores.set(context.owner, store); }
    return store;
  }
  async function readSources(context: MemoryContext, sources: string[], scope?: MemorySourceScope) {
    if (!sources.length) return [];
    const rows = valueOf(await context.client.request<unknown[]>('POST', context.route + '/sources', { sources, ...(scope ? { scope } : {}) }));
    if (!Array.isArray(rows) || rows.some(row => !scopedRow(row) || typeof row.source !== 'string' || !sources.includes(row.source) || (scope && row.scope !== scope))) {
      throw new DomainError('memory_invalid_sources', '平台来源回读失败。');
    }
    return rows as Record<string, unknown>[];
  }
  const content = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  const session = {
    async close() { await task?.close(); },
    async resource(uri: string) {
      if (strict) throw new AgentToolInputError('严格轮次请通过记忆工具读取。');
      const resource = resources.find(entry => entry.uri === uri);
      if (!resource) throw new AgentToolInputError('Resource not found');
      let context: MemoryContext | undefined;
      try {
        context = connection.projectContext();
        const rows = await readMemoryBrief(context, resource.name === 'project_brief' ? 'project' : 'personal');
        connection.projectContext();
        return { contents: [{ uri, mimeType: resource.mimeType, text: JSON.stringify(rows) }] };
      } catch (error) {
        if (!(error instanceof DomainError) || resource.name !== 'personal_preferences' ||
            (context ? !missingMemoryRoute(error) : error.code !== 'project_selection_required')) throw error;
        if (context) connection.projectContext();
        const personal = await session.call(personalListTool.name, {});
        const item = personal.content[0];
        if (!item) throw new DomainError('memory_invalid_sources', '本人偏好读取未返回有效内容');
        return { contents: [{ uri, mimeType: resource.mimeType, text: item.text }] };
      }
    },
    async call(name: string, args: unknown) {
      if (args === undefined) args = {};
      if (name === 'search_tools') {
        const input = SearchLocalAgentToolsInput.safeParse(args);
        if (!input.success) throw new AgentToolInputError(input.error.message);
        return content(searchAgentTools([...localAgentCatalog(options, Boolean(task)), ...extraCatalog], input.data));
      }
      if (strict && strictModeHidden.has(name)) throw new AgentToolInputError('严格轮次请通过记忆简报、搜索或资料工具读取。');
      if (name === 'get_connection_context') {
        if (!record(args) || Object.keys(args).length) throw new AgentToolInputError('Expected empty connection context arguments');
        const context = await connection.getContext();
        return content({ ...(selected?.choice.instance && instanceReport(selected)), ...context });
      }
      if (name === 'list_projects') return content(await connection.listProjects(args));
      if (hasPlatformSkillCapability(name)) {
        connection.assertAccount();
        const data = await executePlatformSkillCapability(personalMemoryContext(12000, readProfile()), name, args);
        connection.assertAccount();
        return content(data);
      }
      let projectCode: string | undefined;
      if (record(args) && args.projectCode !== undefined) {
        const parsed = PublicCodeSchema.safeParse(args.projectCode);
        if (!parsed.success) throw new AgentToolInputError('Invalid projectCode: use an exact code returned by list_projects');
        projectCode = parsed.data;
        const { projectCode: _projectCode, ...rest } = args;
        args = rest;
      }
      const boundContext = () => connection.projectContext(projectCode);
      const runTurn: RunToolMemoryTurn | undefined = task ? (turn, send, finishing) => task.run(boundContext, turn, send, finishing) : undefined;
      const turnKind = turnKinds.get(name);
      if (turnKind && (strict || turnKind === 'finish') && !record(args)) throw new AgentToolInputError('需要提供有效的读取轮次参数。');
      if (turnKind && record(args)) assertRequiredMemoryTurn(args, options);
      const input = turnKind && record(args) ? parseReadTurn(turnKind, args, Boolean(task)) : undefined;
      if (input) {
        const { action, ...turn } = input;
        const send = (context: MemoryContext, current: typeof turn) =>
          context.client.request('POST', context.route + '/read-turn', { ...current, action }).then(valueOf);
        const data = runTurn ? await runTurn(turn, send, action.kind === 'finish') : await send(boundContext(), turn);
        boundContext();
        return content(data);
      }
      if (hasAgentCapability(name, options)) {
        const data = await executeAgentCapability(boundContext(), name, args, options, runTurn);
        boundContext();
        return content(data);
      }
      if (name === personalListTool.name || name === personalReadTool.name) {
        const listing = name === personalListTool.name;
        const input = (listing ? personalListInput : personalReadInput).safeParse(args);
        if (!input.success) throw new AgentToolInputError('Expected a personal memory read with its documented arguments');
        let context: MemoryContext | undefined;
        try { context = boundContext(); } catch (error) {
          if (!(error instanceof DomainError) || error.code !== 'project_selection_required') throw error;
        }
        const account = personalMemoryContext(12000, readProfile());
        connection.assertAccount();
        if (context && account.actor !== context.actor) throw new DomainError('memory_binding_changed', '登录身份已切换，请重启工具会话');
        const { page, verifyProjectSources } = await applicablePersonalMemory(account, { projectCode: context?.projectCode,
          ...('source' in input.data ? { source: input.data.source } : { cursor: input.data.cursor }) });
        const rows = page.items;
        // Personal management remains available even when project memory routes are off.
        if (context && verifyProjectSources) {
          const verified = await readSources(context, rows.map(row => row.revisionSource), 'personal');
          if (rows.some(row => !verified.some(source => source.source === row.revisionSource &&
              source.state === 'preference' && source.text === row.text))) {
            throw new DomainError('memory_source_unavailable', '该偏好的引用已变化，请重新读取当前版本。');
          }
        }
        if (context) boundContext();
        connection.assertAccount();
        return { content: [content(listing ? page : rows[0]).content[0], content({ managementOnly: true, citationSourceField: 'revisionSource', currentSourcesVerified: true }).content[0]] };
      }
      if (name === documentTool.name) {
        const input = MemoryDocumentReadInput.safeParse(args);
        if (!input.success) throw new AgentToolInputError('Expected a document source and valid page or query');
        const page = await readMemoryDocument(boundContext(), input.data);
        boundContext();
        return content([page]);
      }
      if (![brief.name, sourceTool.name, search.name].includes(name)) {
        const hint = name === 'get_project_delivery_brief'
          ? '。本机知识 stdio 不提供交付简报。请改用 HTTP Connector，或在终端执行 tsp tools call get_project_delivery_brief --project CODE。'
          : '。请用 search_tools 核对当前连接的可用工具。';
        throw new AgentToolInputError('Unknown or disabled tool: ' + name + hint);
      }
      const isBrief = name === brief.name;
      const isSource = name === sourceTool.name;
      const common = ['context_receipt'];
      const keys = isBrief ? ['scope', ...common] : isSource ? ['source', 'scope', ...common] : ['query', 'alternates', 'scope', 'dateFrom', 'dateTo', 'budgetChars', ...common];
      const validSearchExtras = name !== search.name || !record(args) || (
        (args.alternates === undefined || (Array.isArray(args.alternates) && args.alternates.length <= 4 &&
          args.alternates.every(item => typeof item === 'string' && item.trim().length > 0 && item.trim().length <= 128))) &&
        (args.dateFrom === undefined || (typeof args.dateFrom === 'string' && !Number.isNaN(Date.parse(args.dateFrom)))) &&
        (args.dateTo === undefined || (typeof args.dateTo === 'string' && !Number.isNaN(Date.parse(args.dateTo)))) &&
        (args.dateFrom === undefined || args.dateTo === undefined || Date.parse(String(args.dateFrom)) <= Date.parse(String(args.dateTo))) &&
        (args.budgetChars === undefined || (typeof args.budgetChars === 'number' && Number.isInteger(args.budgetChars) && args.budgetChars >= 800 && args.budgetChars <= 24000))
      );
      if (!record(args) || Object.keys(args).some(key => !keys.includes(key)) || !validSearchExtras ||
          (args.context_receipt !== undefined && (typeof args.context_receipt !== 'string' || !args.context_receipt || args.context_receipt.length > 64)) ||
          (args.scope !== undefined && args.scope !== 'project' && args.scope !== 'personal') ||
          (isBrief ? args.scope === undefined
          : isSource ? typeof args.source !== 'string' || !args.source || args.source.length > 64
          : typeof args.query !== 'string' || !args.query.trim() || args.query.trim().length > 256)) {
        throw new AgentToolInputError('Expected a memory read with its documented arguments');
      }
      const context = boundContext();
      const working = workingFor(context);
      const snapshot = await working?.read();
      const base = receipts.begin(context.owner, args.context_receipt as string | undefined, snapshot?.epoch);
      const data = isSource ? await readSources(context, [String(args.source)], args.scope) :
        isBrief ? await readMemoryBrief(context, args.scope) : await searchMemory(context, String(args.query), args.scope, {
          alternates: args.alternates as string[] | undefined,
          dateFrom: args.dateFrom as string | undefined,
          dateTo: args.dateTo as string | undefined,
          budgetChars: args.budgetChars as number | undefined,
        });
      if (!Array.isArray(data) || !data.every(scopedRow)) throw new DomainError('memory_invalid_sources', '平台来源范围无效。');
      if (isSource && !data.length) throw new DomainError('memory_source_unavailable', '该来源当前不可读，请重新检索。');
      // Unscoped search spans both scopes. A single source establishes its own
      // scope from the server's response, never from a previous receipt.
      const scope = args.scope ?? (isSource ? data[0]?.scope : undefined);
      if (scope && data.some(row => row.scope !== scope)) throw new DomainError('memory_invalid_sources', '平台返回了其他范围的来源。');
      for (const [source, known] of base.sources) {
        if (scope && known.scope !== scope) base.sources.delete(source);
      }
      const epochKey = (selected: MemorySourceScope) => context.owner + ':' + selected;
      const pending = snapshot ? memoryScopes.filter(selected =>
        (!scope || selected === scope) && activeEpochs.get(epochKey(selected)) !== snapshot.epoch) : [];
      const restoring = pending.length > 0;
      const restore = new Set<string>();
      if (snapshot && restoring) {
        for (const ref of snapshot.sources) {
          if (ref.scope && !pending.includes(ref.scope)) continue;
          base.sources.set(ref.source, { version: ref.version, scope: ref.scope });
          restore.add(ref.source);
        }
      }
      const resetReason = restore.size && pending.every(selected => !activeEpochs.has(epochKey(selected))) ? 'process_restart' : snapshot?.reason;
      const verified = await readSources(context, [...base.sources.keys()], scope);
      boundContext();
      const result = receipts.finish(base, [...data, ...verified.filter(row => restore.has(String(row.source)))], verified, {
        scope, full: returnFull || restoring, forceSource: isSource ? String(args.source) : undefined,
        ...(restoring ? { restoreBudget: { textChars: 8000, rows: 6 } } : {}),
      });
      if (snapshot && working) {
        await working.commit(snapshot, receipts.references(result.metadata.context_receipt), result.metadata.unavailable_sources, scope);
        boundContext();
        for (const selected of pending) activeEpochs.set(epochKey(selected), snapshot.epoch);
      }
      return { content: [content(result.rows).content[0], content({ ...result.metadata, ...(snapshot ? {
        context_epoch: snapshot.epoch, ...(restoring ? { context_reset: resetReason } : {}),
        ...(restoring ? { restored_sources: result.rows.filter(record).map(row => row.source)
          .filter(source => restore.has(String(source))) } : {}),
      } : {}) }).content[0]] };
    },
  };
  return session;
}

function clientHarness(client: unknown) {
  if (typeof client !== 'string') return;
  switch (client.toLowerCase()) {
    case 'codex': case 'codex_cli_rs': case 'codex-mcp-client': return 'codex';
    case 'dsh': case 'dsh-mcp-client': return 'dsh';
    case 'opencode': return 'opencode';
    case 'claudecode': case 'claude-code': return 'claudecode';
    case 'antigravity': case 'antigravity-cli': case 'antigravity-ide': case 'agy': return 'antigravity';
  }
}

// CLI discovery shares the same definitions as stdio without opening a session or sending a heartbeat.
export function selectedWorkspaceTools(selected: SelectedAgent, options: AgentToolOptions) {
  const host = selected.choice.instance;
  const projectCode = selected.choice.project_code ?? undefined;
  const baseOptions = host ? instanceOptions(selected) : { ...options, projectCode };
  const personal = personaTools(selected, Boolean(baseOptions.readOnly));
  const collaboration = collaborationDefinitions({ ...baseOptions, lockProject: true }, !host?.background);
  const extra = [...personal.map(tool => tool.definition), ...collaboration];
  const catalog = extra.map(tool => ({ ...tool, module: localToolModule(tool.name) }));
  return { baseOptions, personal, collaboration, extra, catalog };
}

// Only a configured host starts a heartbeat on initialization. An ordinary
// workspace selection continues to derive on the first collaboration call.
export function selectedWorkspaceSession(selected: SelectedAgent, options: AgentToolOptions) {
  const host = selected.choice.instance;
  const { baseOptions, personal, collaboration, extra, catalog } = selectedWorkspaceTools(selected, options);
  const device = createAgentToolSession(baseOptions, undefined, selected.scope.readProfile, catalog, selected);
  let agent: Awaited<ReturnType<typeof createCollaborationSession>> | undefined;
  let listener: ReturnType<typeof startCodexWake> | undefined;
  let harness: ReturnType<typeof clientHarness>;
  const derive = (health?: (state: 'online' | 'offline') => void) =>
    createCollaborationSession(selected.choice.handle, { ...baseOptions, lockProject: true }, selected, { health, harness,
      wake: !health || !host ? undefined : !host.wake ? 'disabled' : host.harness === 'codex' ? 'starting' : undefined });
  return {
    tools: [...listAgentTools(baseOptions), ...extra],
    async initialize(client: ReturnType<typeof clientHarness>) {
      harness = client;
      if (!host || agent) return;
      const health = instanceHealth(selected, 'mcp');
      let step: ConnectionIssue = 'identity';
      try {
        if (!(await selected.runtime()).project_bound) throw new DomainError('agent_project_unbound', '请确认项目共享范围。');
        step = 'session';
        agent = await derive(health.report);
        step = 'tools';
        await agent.call('list_project_agents', { limit: 1 });
        health.report('online', true);
        if (host.wake && host.harness === 'codex') {
          const wake = instanceHealth(selected, 'wake');
          listener = startCodexWake({ call: agent.call, automaticOnly: agent.automaticOnly, hostHome: host.home,
            runtime: host.runtime, notify(status) { wake.report(status); agent?.setWakeStatus(status); } });
        }
      } catch (error) {
        agent?.close();
        agent = undefined;
        if (error instanceof DomainError && ['agent_scope_unverified', 'agent_private_unsupported'].includes(error.code)) step = 'scope';
        health.report('offline', false, step);
        throw error;
      }
    },
    async close() { listener?.close(); agent?.close(); await device.close(); },
    async resource(uri: string) {
      selected.check();
      const result = await device.resource(uri);
      selected.check();
      return result;
    },
    async call(name: string, input: unknown) {
      selected.check();
      const persona = personal.find(tool => tool.definition.name === name);
      if (persona) return persona.call(input);
      // The owner device supplies the regular local tools. Only named
      // collaboration calls use the independently scoped, derived token.
      const session = collaboration.some(tool => tool.name === name)
        ? agent ??= await derive()
        : device;
      const result = await session.call(name, input);
      selected.check();
      return result;
    },
  };
}

// MCP stdio uses newline-delimited JSON-RPC. Stdout contains protocol frames only.
export async function serveMemoryMcp(options: AgentToolOptions & { agent?: string; instance?: string; memoryTaskId?: string; memoryTaskNeeds?: string } = {}) {
  const managed = options.instance === undefined ? undefined : selectedAgent(readAuthConfig, options.instance);
  if (managed) {
    if (options.agent !== undefined || options.projectCode || options.readOnly || options.lockProject || options.requireMemoryTurn ||
        options.personalManagement || options.allowPersonalExperienceWrite || options.allowProjectExperienceWrite ||
        options.memoryTaskId || options.memoryTaskNeeds || process.env.TSP_MEMORY_TASK_ID) {
      throw new DomainError('agent_options_conflict', '专属客户端使用保存的分身及接入选项，不能临时覆盖。');
    }
    options = instanceOptions(managed);
  }
  const handle = options.agent ?? (process.env.TSP_AGENT_SESSION_TOKEN ? process.env.TSP_AGENT_HANDLE : undefined);
  if (!handle && (options.agent !== undefined || process.env.TSP_AGENT_SESSION_TOKEN)) {
    throw new DomainError('invalid_agent_handle', '请提供当前分身的 --agent 名称或 TSP_AGENT_HANDLE。');
  }
  const strict = !!handle || agentRequiresMemoryTurn(options);
  if (handle) validateCollaborationOptions(handle, options);
  const taskId = options.memoryTaskId ?? process.env.TSP_MEMORY_TASK_ID;
  if (taskId !== undefined && (!strict || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u.test(taskId))) {
    throw new DomainError('memory_task_invalid', '单题任务需要简短的任务 ID 和严格轮次模式。');
  }
  const configuredNeeds = options.memoryTaskNeeds ?? process.env.TSP_MEMORY_TASK_NEEDS;
  const needs = MemoryEvidenceNeeds.optional().safeParse(configuredNeeds?.split(',').map(kind => kind.trim()));
  if (!needs.success || (configuredNeeds !== undefined && taskId === undefined)) {
    throw new DomainError('memory_task_invalid', '指定取证要求时需要单题任务，类型支持 project_original 和 personal_preference。');
  }
  const task = taskId === undefined ? undefined : new MemoryTaskTurn(needs.data);
  let collaboration: Awaited<ReturnType<typeof createCollaborationSession>> | undefined;
  const selected = managed ?? (!handle && !task ? optionalAgent(options.projectCode) : undefined);
  const workspace = selected && selectedWorkspaceSession(selected, options);
  // Host stdio stays pinned to its configured device profile, independent of shell overrides.
  const session = workspace ?? createAgentToolSession(options, task, readAuthConfig);
  let initialized = false;
  const reply = (id: unknown, fields: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...fields }) + '\n');
  const fail = (id: unknown, code: number, message: string) => reply(id, { error: { code, message } });
  async function frame(line: string) {
    let msg: unknown;
    try { msg = JSON.parse(line); } catch { fail(null, -32700, 'Parse error'); return; }
    if (!record(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
        (msg.id !== undefined && typeof msg.id !== 'number' && typeof msg.id !== 'string')) {
      fail(null, -32600, 'Invalid request'); return;
    }
    if (msg.id === undefined) return;
    const id = msg.id, params = record(msg.params) ? msg.params : {};
    if (msg.method === 'initialize') {
      if (typeof params.protocolVersion !== 'string') { fail(id, -32602, 'Missing protocolVersion'); return; }
      if (!initialized) {
        const harness = clientHarness(record(params.clientInfo) ? params.clientInfo.name : undefined);
        if (handle) collaboration = await createCollaborationSession(handle, options, undefined, { harness });
        else if (managed) {
          try { await workspace?.initialize(harness); }
          catch (error) { fail(id, -32002, error instanceof DomainError ? error.code : 'agent_init_failed'); return; }
        } else await workspace?.initialize(harness);
      }
      initialized = true;
      reply(id, { result: { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {}, ...(!strict ? { resources: {} } : {}) }, serverInfo: { name: collaboration ? 'tsp-agent' : 'tsp-memory', version: '0.3.1' },
        instructions: collaboration?.instructions ?? [
          ...(workspace ? ['当前工作区已选择 Agent。用 get_agent_runtime 核对人格和技能清单，按需用 get_agent_skill 读说明或用 resume_agent_work 接续工作。技能与记忆不授予操作权限。'] : []),
          ...(managed?.choice.instance?.privateChat ? ['可处理本人分身私聊。发送私聊时使用 visibility="private" 并省略 projectCode。'] : []),
          ...(options.readOnly ? ['该 MCP 仅提供只读检索。'] : []),
          '查找本连接的工具时可调用 search_tools，传完整工具名和 includeSchema=true 可获取单项输入定义。',
          options.lockProject && options.projectCode ? '此连接固定当前项目。用 get_connection_context 核实账号和项目，后续调用沿用此项目。'
            : '平台连接与项目选择相互独立。首次需要项目资料但默认项目不明时，用 get_connection_context 查看账号和默认项目，list_projects 按操作者意图查找准确项目；随后在工具参数中传 projectCode，或使用启动 --project。不要自动选第一个项目，不要在 DSH 等宿主的安装目录创建工作区绑定。已明确项目后不必每题重复发现；不同项目的回执不能混用。',
          ...(task ? projectRetrievalPolicy.filter(line => line !== memoryTurnGuidance) : projectRetrievalPolicy),
          task ? '此连接只用于当前一道题。首次取证选择顶层 goal（diagnosis 排障、release 发布、format 本人格式、context 项目背景、general 其他）。同题各步沿用 goal。宿主续接回执。需要原文时将证据的 source 原样传入，查询本人格式用 scope="personal"。根据 evidence 和 gaps 选下一步；有结论或确需澄清时调用 finish_memory_read，传 goal 和 reason。'
            : strict ? strictMemoryTurnGuidance : '本机工具查询我的格式或工作习惯时，优先 list_personal_memories；已知偏好条目编号时用 read_personal_memory。按问题查本人既往记录时用 search_memory 并传 scope: "personal"。',
          ...(task?.needs ? ['本题要求的证据类别为 ' + task.needs.join('、') + '。每步查看 proof.missing，自选工具核对缺项。作答前调用 finish_memory_read，答案中的来源引用使用 proof.citations。'] : []),
        ].join('\n') } });
    } else if (msg.method === 'ping') reply(id, { result: {} });
    else if (!initialized) fail(id, -32002, 'Initialize the server first');
    else if (msg.method === 'tools/list') reply(id, { result: { tools: collaboration?.tools ?? workspace?.tools ?? listAgentTools(options, Boolean(task)) } });
    else if (msg.method === 'resources/list' || msg.method === 'resources/templates/list') {
      if (params.cursor !== undefined) { fail(id, -32602, 'Invalid cursor'); return; }
      reply(id, { result: msg.method === 'resources/list' ? { resources: strict ? [] : resources } : { resourceTemplates: [] } });
    } else if (msg.method === 'resources/read') {
      if (typeof params.uri !== 'string' || Object.keys(params).some(key => key !== 'uri' && key !== '_meta')) {
        fail(id, -32602, 'Expected a resource URI'); return;
      }
      if (strict || !resources.some(resource => resource.uri === params.uri)) { fail(id, -32002, 'Resource not found'); return; }
      try { reply(id, { result: await session.resource(params.uri) }); }
      catch (error) { fail(id, -32603, error instanceof DomainError ? error.code : 'memory_read_failed'); }
    } else if (msg.method === 'tools/call') {
      if (typeof params.name !== 'string') { fail(id, -32602, 'Expected a tool name'); return; }
      try { reply(id, { result: await (collaboration ?? session).call(params.name, params.arguments) }); }
      catch (error) {
        if (error instanceof AgentToolInputError) fail(id, -32602, error.message);
        else reply(id, { result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.code + ': ' + error.message : 'agent_tool_failed' }] } });
      }
    } else fail(id, -32601, 'Method not found');
  }
  process.stdin.setEncoding('utf8');
  let pending = '';
  try {
    for await (const chunk of process.stdin) {
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf('\n')) >= 0) {
        if (end > 65536) throw new DomainError('mcp_frame_too_large', 'MCP 消息超出上限');
        const line = pending.slice(0, end); pending = pending.slice(end + 1);
        if (line.trim()) await frame(line);
      }
      if (pending.length > 65536) throw new DomainError('mcp_frame_too_large', 'MCP 消息超出上限');
    }
    if (pending.trim()) await frame(pending);
  } finally { collaboration?.close(); await session.close(); }
}
