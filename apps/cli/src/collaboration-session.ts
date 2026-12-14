import { AgentHandleSchema, PublicCodeSchema } from '@team-synergy/contracts';
import { collaborationTools, DomainError, inboxGuidance, type CollaborationToolName } from '@team-synergy/domain';
import { z } from 'zod';
import { createApiClient, type ApiResult } from './api-client.js';
import { readAuthConfig } from './auth-store.js';
import { configuredApiUrl } from './env.js';
import { AgentToolInputError, type AgentToolOptions } from './agent-capabilities.js';
import type { SelectedAgent } from './agent-persona.js';

const projectHelp = '查看项目分身前，请让操作者用 tsp project list 确认项目编码，确保当前分身已共享到该项目，再传入 projectCode 或以 --project CODE 启动。';
const taskHelp = '要核对项目任务，请让操作者在已登录的 CLI 运行 tsp task status <task_code>，核实返回的项目编码。';
const privateHelp = '私有咨询仅限本人分身，请用不带 --project 的连接，在 send_agent_message 中传入目标分身编码 target_agent_code 和 visibility="private"，省略 projectCode。';
const readOnlyHelp = '此只读连接仅提供 list_project_agents。';

function data<T>(result: ApiResult<T>) {
  if (!result.ok) throw new DomainError(result.error.code, result.error.message);
  return result.data;
}

export function collaborationDefinitions(options: AgentToolOptions) {
  return Object.entries(collaborationTools).filter(([, tool]) => !options.readOnly || tool.readOnly).map(([name, tool]) => ({
    name, description: name === 'poll_agent_inbox' ? inboxGuidance + taskHelp : tool.description,
    inputSchema: z.toJSONSchema(tool.schema, { io: 'input' }), annotations: { readOnlyHint: tool.readOnly },
  }));
}

export async function createCollaborationSession(handle: string, options: AgentToolOptions, selected?: SelectedAgent) {
  if (!AgentHandleSchema.safeParse(handle).success) throw new DomainError('invalid_agent_handle', '分身名称无效');
  if (options.projectCode !== undefined && !PublicCodeSchema.safeParse(options.projectCode).success)
    throw new DomainError('invalid_project_code', projectHelp);
  selected?.check();
  const api = selected?.scope.auth.api_url || configuredApiUrl() || readAuthConfig()?.api_url;
  if (!api) throw new DomainError('login_required', '请先通过 tsp auth login 登录设备');
  let token = process.env.TSP_AGENT_SESSION_TOKEN;
  let code = process.env.TSP_AGENT_CODE;
  if (token) {
    if (process.env.TSP_AGENT_HANDLE?.replace(/^@/, '').toLowerCase() !== handle.replace(/^@/, '').toLowerCase())
      throw new DomainError('agent_mismatch', '当前进程绑定了其他分身');
  } else {
    const device = selected?.scope.client ?? createApiClient({ baseUrl: api, redirect: 'error', requestTimeoutMs: 10_000 });
    const result = data(await device.permissionsRequest('POST', '/agents/sessions/derive', { handle }));
    const parsed = z.object({ session_token: z.string().min(1), agent: z.object({ agent_code: PublicCodeSchema }) }).safeParse(result);
    if (!parsed.success) throw new DomainError('invalid_agent_session', '服务端返回了无效分身会话');
    token = parsed.data.session_token;
    code = parsed.data.agent.agent_code;
  }
  selected?.check();
  if (selected && selected.choice.agent_code !== code) throw new DomainError('agent_mismatch', '派生会话与当前工作区 Agent 不一致');
  if (!PublicCodeSchema.safeParse(code).success) throw new DomainError('invalid_agent_session', '分身编码无效');
  const client = createApiClient({ baseUrl: api, deviceToken: token, redirect: 'error', requestTimeoutMs: 10_000 });
  const heartbeat = () => client.permissionsRequest('POST', '/agents/' + code + '/heartbeat', {});
  data(await heartbeat());
  const timer = setInterval(() => {
    try { selected?.check(); } catch { clearInterval(timer); return; }
    void heartbeat();
  }, 30_000).unref();
  const tools = collaborationDefinitions(options);
  return {
    tools,
    instructions: [
      `当前分身 ${handle.trim()}（${code}）。`,
      options.projectCode ? `${options.lockProject ? '固定' : '默认'}项目编码为 ${options.projectCode}。` : projectHelp,
      options.readOnly ? readOnlyHelp
        : '用 list_project_agents 查看项目分身。确认目标后用 send_agent_message 发起协作。领取收件任务用 poll_agent_inbox，回复用 reply_agent_task 和 a2a_task_code。' + privateHelp,
    ].join('\n'),
    async call(name: string, input: unknown) {
      selected?.check();
      if (!tools.some(tool => tool.name === name)) {
        if (options.readOnly) throw new AgentToolInputError(readOnlyHelp);
        if (name === 'get_task') throw new AgentToolInputError(taskHelp);
        throw new AgentToolInputError('此连接只提供分身协作工具，请用 tools/list 查看。核对平台账号和项目请另用普通 tsp mcp。');
      }
      const parsed = collaborationTools[name as CollaborationToolName].schema.safeParse(input ?? {});
      if (!parsed.success) throw new AgentToolInputError('工具参数无效');
      const projectCode = parsed.data.projectCode ?? options.projectCode;
      if (name === 'list_project_agents' && !projectCode) throw new AgentToolInputError(projectHelp);
      if (projectCode && 'visibility' in parsed.data && parsed.data.visibility === 'private') throw new AgentToolInputError(privateHelp);
      if (parsed.data.projectCode && options.lockProject && parsed.data.projectCode !== options.projectCode)
        throw new AgentToolInputError('项目与启动参数不符');
      const result = data(await client.permissionsRequest('POST', '/agents/tools/' + name, {
        ...parsed.data, projectCode,
      }));
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
    },
    resource() { throw new DomainError('resource_not_found', '分身连接没有此资源'); },
    close() { clearInterval(timer); },
  };
}
