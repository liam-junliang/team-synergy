import { z } from 'zod';
import { AgentToolModuleSchema, agentToolModules as modules, code as PublicCodeSchema, type AgentToolModule } from './agent-action-definition.js';

const moduleKeys = AgentToolModuleSchema.options;
const toolName = /^[a-z]+(?:_[a-z0-9]+)+$/i;
const offset = z.int().min(0).max(2147483647).optional().describe('翻页时沿用查询条件，传上次返回的 nextOffset。');

const projectListInput = (queryLimit: number, pageSize: number) => z.strictObject({
  query: z.string().trim().min(1).max(queryLimit).optional(),
  offset,
  limit: z.int().min(1).max(100).default(pageSize),
});

// Preserve each transport's existing query and page-size limits.
export const ListAgentProjectsInput = projectListInput(256, 40);
export const ListLocalAgentProjectsInput = projectListInput(200, 30);

/** Apply after authorization and matching so page totals never count hidden entries. */
export function agentDiscoveryPage<T>(matches: readonly T[], limit: number, start = 0) {
  const end = start + limit;
  const truncated = end < matches.length;
  return { items: matches.slice(start, end), total: matches.length, truncated, nextOffset: truncated ? end : null };
}

export const SearchLocalAgentToolsInput = z.strictObject({
  module: AgentToolModuleSchema.optional(),
  query: z.string().trim().max(128).optional().describe('工具名称或中文、英文关键词，如“记忆”“分派”“task status”。'),
  access: z.enum(['read', 'write']).optional().describe('read 仅查只读工具，write 仅查可能改变状态的工具。'),
  offset,
  limit: z.int().min(1).max(20).default(8),
  includeSchema: z.boolean().optional().describe('query 为完整工具名时，附上该工具当前的 inputSchema。'),
}).refine(input => !input.includeSchema || toolName.test(input.query ?? ''), {
  path: ['query'], message: '获取输入定义时，请在 query 中填写完整工具名，例如 read_project_material。',
});

export const SearchAgentToolsInput = SearchLocalAgentToolsInput.safeExtend({
  projectCode: PublicCodeSchema.optional().describe('可选目标项目。提供时，目录按当前项目角色过滤操作。'),
});

type SearchInput = z.output<typeof SearchAgentToolsInput>;
type ToolSummary = {
  name: string;
  module: AgentToolModule;
  description: string;
  annotations: { readOnlyHint: boolean };
} & ({ inputSchema: object } | { schema: z.ZodType });

const equivalentTerms = [
  ['search', 'find', 'lookup', '查找', '检索', '搜索'],
  ['create', 'add', '创建', '新建', '新增', '添加'],
  ['team', 'teams', '团队'],
  ['project', 'projects', '项目'],
  ['member', 'members', '成员'],
  ['rename', 'update', 'revise', '改名', '更新', '修改', '调整', '修订'],
  ['repository', 'repositories', 'repo', '仓库'],
  ['defect', 'defects', 'bug', '缺陷'],
  ['remove', '撤销', '移除', '移出'],
  ['document', 'documents', 'doc', 'docs', '文档', '资料'],
  ['brief', 'overview', 'summary', '简报', '概况', '概览', '摘要'],
  ['memory', '记忆'],
  ['status', 'state', 'progress', '状态', '进度'],
  ['assign', 'assignment', '分派', '指派'],
  ['list project agents', '项目分身', '分身列表'],
  ['inbox', 'unread messages', 'unread message', 'check messages', 'read messages', '收件箱', '收件', '未读消息', '未读', '查收消息'],
  ['message', 'messages', '消息', '咨询'],
  ['send', '发送'],
  ['reply', 'reply to', 'respond to', '回复', '答复'],
  ['delegate', 'delegation', '委派'],
  ['todo', 'todos', 'my work', 'my task', 'my tasks', 'my assignments', '待办', '待处理', '我的工作'],
  ['wiki graph', 'knowledge graph', '知识图谱'],
  ['claim', '领取'],
  ['draft', '草稿'],
  ['evidence', '证据', '凭证'],
  ['test', 'testing', '测试'],
];
// “分身” means a registered collaborator in the UI. A global Agent alias would also match plugins.
// These words supplement a visible tool, never add a tool or change its read/write annotation.
const collaborationTerms = new Map([
  ['list_project_agents', new Set(['分身', '查看', '查询', '查找', 'show', 'view'])],
  ['send_agent_message', new Set(['分身'])],
  ['poll_agent_inbox', new Set(['分身'])],
  ['reply_agent_task', new Set(['分身', '消息'])],
  ['agent_collaboration', new Set(['分身', 'session', 'lead', 'coordination', 'handoff', '派活', '派工'])],
]);
const inboxVerbs = ['查看', '读取', '查收', '检查', '打开', 'view', 'read', 'check', 'open'];
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s_-]+/gu, ' ').trim();
const aliases = new Map(equivalentTerms.flatMap(group => group.map(term => [term, group] as const)));
const phrases = [...aliases.keys()].filter(term => /[\s\p{Script=Han}]/u.test(term)).sort((a, b) => b.length - a.length);

function searchTokens(query: string) {
  // ICU may split domain words such as 收件箱 into 收件 and 箱, losing the inbox alias.
  const tokens = new Set<string>();
  for (const phrase of phrases) {
    if (!query.includes(phrase)) continue;
    tokens.add(phrase);
    query = query.replaceAll(phrase, ' ');
  }
  for (const word of segmenter.segment(query)) if (word.isWordLike) tokens.add(word.segment);
  // A request to check the inbox should find poll_agent_inbox. Generic “read tasks” should not.
  if ([...tokens].some(token => aliases.get(token)?.[0] === 'inbox')) {
    for (const verb of inboxVerbs) tokens.delete(verb);
  }
  return [...tokens];
}

function matchScore(tool: ToolSummary, query: string, tokens: readonly string[]): number {
  const name = normalize(tool.name);
  if (name === query) return 100;
  const description = normalize(tool.description);
  const collaboration = collaborationTerms.get(tool.name);
  const module = modules[tool.module];
  const topic = normalize(`${tool.module} ${module.title} ${module.keywords}`);
  let score = 0;
  for (const token of tokens) {
    const terms = aliases.get(token) ?? [token];
    if (terms.some(term => name.includes(term))) score += 6;
    else if (terms.some(term => collaboration?.has(term) || description.includes(term))) score += 3;
    else if (terms.some(term => topic.includes(term))) score += 1;
    else return 0;
  }
  return score + (name.includes(query) ? 3 : 0);
}

/** Search only the caller's live descriptors. Expand at most one schema on explicit request. */
export function searchAgentTools(visible: readonly ToolSummary[], input: SearchInput) {
  const scoped = visible.filter(tool => (!input.module || tool.module === input.module) &&
    (!input.access || tool.annotations.readOnlyHint === (input.access === 'read')));
  const modulesInScope = moduleKeys.flatMap(module => {
    const toolCount = scoped.filter(tool => tool.module === module).length;
    const { title, description } = modules[module];
    return toolCount ? [{ module, title, description, toolCount }] : [];
  });
  const query = normalize(input.query ?? '');
  if (!input.module && !query) return { modules: modulesInScope };

  const exactName = toolName.test(input.query ?? '');
  const tokens = exactName || !query ? [] : searchTokens(query);
  const candidates = scoped
    .map(tool => ({ tool, score: exactName ? Number(normalize(tool.name) === query) : (query ? matchScore(tool, query, tokens) : 1) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score);
  const matchedModules = new Set(candidates.map(item => item.tool.module));
  const { items, ...page } = agentDiscoveryPage(candidates, input.limit, input.offset);
  const tools = items.map(({ tool }) => ({
    name: tool.name, module: tool.module, description: tool.description, readOnly: tool.annotations.readOnlyHint,
    ...(input.includeSchema && exactName ? {
      inputSchema: 'inputSchema' in tool ? tool.inputSchema : z.toJSONSchema(tool.schema, { io: 'input' }),
    } : {}),
  }));
  return {
    modules: matchedModules.size ? modulesInScope.filter(item => matchedModules.has(item.module)) : modulesInScope,
    tools,
    ...page,
  };
}
