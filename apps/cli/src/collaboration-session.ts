import { isDeepStrictEqual } from 'node:util';
import { AgentHandleSchema, PublicCodeSchema, type AgentHarnessKind, type AgentWakeStatus } from '@team-synergy/contracts';
import { collaborationTools, DomainError, inboxGuidance, type CollaborationToolName } from '@team-synergy/domain';
import { z } from 'zod';
import { createApiClient, type ApiResult } from './api-client.js';
import { readAuthConfig } from './auth-store.js';
import { configuredApiUrl } from './env.js';
import { AgentToolInputError, type AgentToolOptions } from './agent-capabilities.js';
import type { SelectedAgent } from './agent-persona.js';

const projectHelp = '查看项目分身前，请让操作者用 tsp project list 确认项目编码，确保当前分身已共享到该项目，再传入 projectCode 或以 --project CODE 启动。';
const taskHelp = '要核对项目任务，请让操作者在已登录的 CLI 运行 tsp task status <task_code>，核实返回的项目编码。';
const privateHelp = '私有咨询仅限本人分身，请用已开启 --private-chat 的本地实例，或不带 --project 的独立连接。在 send_agent_message 中传入目标分身编码 target_agent_code 和 visibility="private"，省略 projectCode。';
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

export function validateCollaborationOptions(handle: string, options: AgentToolOptions) {
  if (!AgentHandleSchema.safeParse(handle).success) throw new DomainError('invalid_agent_handle', '分身名称无效');
  if (options.projectCode !== undefined && !PublicCodeSchema.safeParse(options.projectCode).success)
    throw new DomainError('invalid_project_code', projectHelp);
}

export async function createCollaborationSession(handle: string, options: AgentToolOptions, selected?: SelectedAgent,
  lifecycle?: { harness?: AgentHarnessKind; wake?: AgentWakeStatus; health?: (state: 'online' | 'offline') => void }) {
  validateCollaborationOptions(handle, options);
  selected?.check();
  const api = selected?.scope.auth.api_url || configuredApiUrl() || readAuthConfig()?.api_url;
  if (!api) throw new DomainError('login_required', '请先通过 tsp auth login 登录设备');
  let token = process.env.TSP_AGENT_SESSION_TOKEN;
  let code = process.env.TSP_AGENT_CODE;
  const host = selected?.choice.instance;
  const harness = host?.harness ?? lifecycle?.harness;
  const privateChat = Boolean(host?.privateChat && options.lockProject && options.projectCode);
  const scope = host && selected ? { agent_code: selected.choice.agent_code, project_code: selected.choice.project_code,
    private_chat: privateChat, read_only: host.readOnly } : undefined;
  let automaticOnly = false;
  let reportWake = false;
  let wakeStatus = lifecycle?.wake;
  let expires = Infinity;
  let closed = false;
  async function issue() {
    const device = selected?.scope.client ?? createApiClient({ baseUrl: api, redirect: 'error', requestTimeoutMs: 10_000 });
    const result = data(await device.permissionsRequest('POST', '/agents/sessions/derive', {
      handle, ...(harness && { harness_kind: harness }), ...(scope && { scope }),
    }));
    const parsed = z.object({ session_token: z.string().min(1), expires_at: z.iso.datetime().optional(),
      agent: z.object({ agent_code: PublicCodeSchema }), scope: z.unknown().optional(),
      capabilities: z.object({ automatic_only: z.boolean().optional(), include_private: z.boolean().optional(),
        wake_status: z.boolean().optional() }).optional() }).safeParse(result);
    if (!parsed.success) throw new DomainError('invalid_agent_session', '服务端返回了无效分身会话');
    selected?.check();
    if (selected && selected.choice.agent_code !== parsed.data.agent.agent_code)
      throw new DomainError('agent_mismatch', '派生会话与当前工作区 Agent 不一致');
    if (scope && !isDeepStrictEqual(parsed.data.scope, scope))
      throw new DomainError('agent_scope_unverified', '平台未确认所选分身、项目和权限，请核对服务端版本后重试。');
    if (privateChat && !parsed.data.capabilities?.include_private) throw new DomainError('agent_private_unsupported', '请先升级服务端以支持指定项目及本人私聊。');
    automaticOnly = parsed.data.capabilities?.automatic_only === true;
    reportWake = parsed.data.capabilities?.wake_status === true;
    token = parsed.data.session_token;
    code = parsed.data.agent.agent_code;
    expires = parsed.data.expires_at ? Date.parse(parsed.data.expires_at) : Infinity;
  }
  if (token) {
    if (process.env.TSP_AGENT_HANDLE?.replace(/^@/, '').toLowerCase() !== handle.replace(/^@/, '').toLowerCase())
      throw new DomainError('agent_mismatch', '当前进程绑定了其他分身');
  } else await issue();
  selected?.check();
  if (selected && selected.choice.agent_code !== code) throw new DomainError('agent_mismatch', '派生会话与当前工作区 Agent 不一致');
  if (!PublicCodeSchema.safeParse(code).success) throw new DomainError('invalid_agent_session', '分身编码无效');
  const scopedClient = () => createApiClient({ baseUrl: api, deviceToken: token, redirect: 'error', requestTimeoutMs: 10_000 });
  let client = scopedClient();
  let renewal: Promise<void> | undefined;
  async function active() {
    selected?.check();
    // A machine can sleep through the sliding heartbeat window. Only renew
    // after a known expiry, never in response to a rejected credential.
    if (!closed && selected && host && expires <= Date.now()) {
      renewal ??= (async () => {
        if (!(await selected.runtime()).project_bound) throw new DomainError('agent_project_unbound', '请确认项目共享范围。');
        await issue();
        client = scopedClient();
      })().finally(() => { renewal = undefined; });
      await renewal;
    }
    if (closed) throw new DomainError('agent_session_closed', '此分身会话已停止。');
    return client;
  }
  function verify(result: ApiResult<unknown>) {
    selected?.check();
    if (!result.ok && result.error.code === 'unauthorized') {
      closed = true;
      lifecycle?.health?.('offline');
    }
    return data(result);
  }
  async function heartbeat() {
    const current = await active();
    const receipt = verify(await current.permissionsRequest('POST', '/agents/' + code + '/heartbeat',
      reportWake && wakeStatus ? { wake_status: wakeStatus } : {}));
    const expiry = z.object({ expires_at: z.iso.datetime() }).safeParse(receipt);
    if (current === client && expiry.success) expires = Date.parse(expiry.data.expires_at);
    if (!closed) lifecycle?.health?.('online');
  }
  await heartbeat();
  let scheduled = Promise.resolve();
  function refresh() {
    scheduled = scheduled.then(async () => {
      if (!closed) await heartbeat();
    }).catch(() => {
      if (!closed) lifecycle?.health?.('offline');
      try { selected?.check(); } catch { clearInterval(timer); }
    });
  }
  const timer = setInterval(refresh, 30_000).unref();
  const tools = collaborationDefinitions(options);
  return {
    tools, automaticOnly,
    setWakeStatus(next: AgentWakeStatus | 'replied') {
      // Only a committed conditional reply updates the server-side success time.
      const status = next === 'replied' ? 'listening' : next;
      if (!reportWake || status === wakeStatus || closed) return;
      wakeStatus = status;
      refresh();
    },
    instructions: [
      `当前分身 ${handle.trim()}（${code}）。`,
      options.projectCode ? `${options.lockProject ? '固定' : '默认'}项目编码为 ${options.projectCode}。` : projectHelp,
      options.readOnly ? readOnlyHelp
        : '用 list_project_agents 查看项目分身。确认目标后用 send_agent_message 发起协作。领取收件任务用 poll_agent_inbox，回复用 reply_agent_task 和 a2a_task_code。' + privateHelp,
    ].join('\n'),
    async call(name: string, input: unknown) {
      if (closed) throw new DomainError('agent_session_closed', '此分身会话已停止。');
      selected?.check();
      if (!tools.some(tool => tool.name === name)) {
        if (options.readOnly) throw new AgentToolInputError(readOnlyHelp);
        if (name === 'get_task') throw new AgentToolInputError(taskHelp);
        throw new AgentToolInputError('此连接只提供分身协作工具，请用 tools/list 查看。核对平台账号和项目请另用普通 tsp mcp。');
      }
      const parsed = collaborationTools[name as CollaborationToolName].schema.safeParse(input ?? {});
      if (!parsed.success) throw new AgentToolInputError('工具参数无效');
      const privateSend = 'visibility' in parsed.data && parsed.data.visibility === 'private';
      const projectCode = parsed.data.projectCode ?? (privateChat && privateSend ? undefined : options.projectCode);
      if (name === 'list_project_agents' && !projectCode) throw new AgentToolInputError(projectHelp);
      if (projectCode && privateSend) throw new AgentToolInputError(privateHelp);
      if ('include_private' in parsed.data && parsed.data.include_private && !privateChat)
        throw new AgentToolInputError('此连接未开启本人分身私聊。');
      if (parsed.data.projectCode && options.lockProject && parsed.data.projectCode !== options.projectCode)
        throw new AgentToolInputError('项目与启动参数不符');
      const current = await active();
      if ('automatic_only' in parsed.data && parsed.data.automatic_only && !automaticOnly)
        throw new AgentToolInputError('服务端未确认仅领取可自动答复的咨询。');
      const result = verify(await current.permissionsRequest('POST', '/agents/tools/' + name, {
        ...parsed.data, projectCode, ...(privateChat && ['poll_agent_inbox', 'reply_agent_task'].includes(name) &&
          !('include_private' in parsed.data) && { include_private: true }),
      }));
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
    },
    resource() { throw new DomainError('resource_not_found', '分身连接没有此资源'); },
    close() { closed = true; clearInterval(timer); lifecycle?.health?.('offline'); },
  };
}
