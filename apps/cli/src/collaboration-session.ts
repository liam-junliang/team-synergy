import { AgentHandleSchema, PublicCodeSchema } from '@team-synergy/contracts';
import { collaborationTools, DomainError, type CollaborationToolName } from '@team-synergy/domain';
import { z } from 'zod';
import { createApiClient, type ApiResult } from './api-client.js';
import { readAuthConfig } from './auth-store.js';
import { configuredApiUrl } from './env.js';
import { AgentToolInputError, type AgentToolOptions } from './agent-capabilities.js';

function data<T>(result: ApiResult<T>) {
  if (!result.ok) throw new DomainError(result.error.code, result.error.message);
  return result.data;
}

export async function createCollaborationSession(handle: string, options: AgentToolOptions) {
  if (!AgentHandleSchema.safeParse(handle).success) throw new DomainError('invalid_agent_handle', '分身名称无效');
  const api = configuredApiUrl() || readAuthConfig()?.api_url;
  if (!api) throw new DomainError('login_required', '请先通过 tsp auth login 登录设备');
  let token = process.env.TSP_AGENT_SESSION_TOKEN;
  let code = process.env.TSP_AGENT_CODE;
  if (token) {
    if (process.env.TSP_AGENT_HANDLE?.replace(/^@/, '').toLowerCase() !== handle.replace(/^@/, '').toLowerCase())
      throw new DomainError('agent_mismatch', '当前进程绑定了其他分身');
  } else {
    const device = createApiClient({ baseUrl: api, redirect: 'error', requestTimeoutMs: 10_000 });
    const result = data(await device.permissionsRequest('POST', '/agents/sessions/derive', { handle }));
    const parsed = z.object({ session_token: z.string().min(1), agent: z.object({ agent_code: PublicCodeSchema }) }).safeParse(result);
    if (!parsed.success) throw new DomainError('invalid_agent_session', '服务端返回了无效分身会话');
    token = parsed.data.session_token;
    code = parsed.data.agent.agent_code;
  }
  if (!PublicCodeSchema.safeParse(code).success) throw new DomainError('invalid_agent_session', '分身编码无效');
  const client = createApiClient({ baseUrl: api, deviceToken: token, redirect: 'error', requestTimeoutMs: 10_000 });
  const heartbeat = () => client.permissionsRequest('POST', '/agents/' + code + '/heartbeat', {});
  data(await heartbeat());
  const timer = setInterval(() => { void heartbeat(); }, 30_000).unref();
  const tools = Object.entries(collaborationTools).filter(([, tool]) => !options.readOnly || tool.readOnly).map(([name, tool]) => ({
    name, description: tool.description, inputSchema: z.toJSONSchema(tool.schema, { io: 'input' }), annotations: { readOnlyHint: tool.readOnly },
  }));
  return {
    tools,
    async call(name: string, input: unknown) {
      if (!tools.some(tool => tool.name === name)) throw new AgentToolInputError('当前分身没有该工具');
      const parsed = collaborationTools[name as CollaborationToolName].schema.safeParse(input ?? {});
      if (!parsed.success) throw new AgentToolInputError('工具参数无效');
      if (parsed.data.projectCode && options.lockProject && parsed.data.projectCode !== options.projectCode)
        throw new AgentToolInputError('项目与启动参数不符');
      const result = data(await client.permissionsRequest('POST', '/agents/tools/' + name, {
        ...parsed.data, projectCode: parsed.data.projectCode ?? options.projectCode,
      }));
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
    },
    resource() { throw new DomainError('resource_not_found', '分身连接没有此资源'); },
    close() { clearInterval(timer); },
  };
}
