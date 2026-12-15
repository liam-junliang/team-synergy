import { createHash } from 'node:crypto';
import { agentDiscoveryPage, ListLocalAgentProjectsInput, PublicCodeSchema } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { AgentToolInputError } from './agent-capabilities.js';
import { createApiClient } from './api-client.js';
import { readInteractiveAuthConfig } from './auth-store.js';
import { deviceLoginHelp } from './browser-auth.js';
import { normalizeApiUrl } from './device-identity.js';
import { configuredApiUrl } from './env.js';
import { memoryContext, valueOf } from './memory.js';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);
const selectionHelp = '没有默认项目：用户只说“这个项目”等不明确指代时，先询问项目，停止读取项目内容，不自行猜选。用户已明确项目名称时，可调用 list_projects 定位对应编码，再传入 projectCode。也可用 tsp mcp --project <编码> 或 tsp project bind 设置默认项目。';
const loginHelp = '本机 Agent 工具需要设备登录档案，仅设置环境变量无法连接。' + deviceLoginHelp;
const knowledgeHelp = '本机 stdio 可查项目资料、记忆和代码。查看交付简报请使用 HTTP Connector 或 CLI。';

/** A connection can advertise tools before login or project selection. */
export function createAgentConnection(options: { projectCode?: string; lockProject?: boolean } = {}, readProfile = readInteractiveAuthConfig) {
  let accountIdentity: string | undefined;
  let defaultOwner: string | undefined;

  function authenticated() {
    const auth = readProfile();
    if (!auth?.device_token) {
      if (accountIdentity) throw new DomainError('memory_binding_changed', '登录身份已变化，请重启 Agent 工具连接');
      throw new DomainError('login_required', loginHelp + '登录后重试工具调用，无需重新配置 MCP。');
    }
    const api = normalizeApiUrl(auth.api_url);
    const identity = createHash('sha256').update(JSON.stringify([api, auth.user_code, auth.device_code,
      auth.session_code, auth.session_code && auth.device_code ? undefined : auth.device_token])).digest('hex');
    if (accountIdentity && identity !== accountIdentity) throw new DomainError('memory_binding_changed', '登录身份已变化，请重启 Agent 工具连接');
    const envApi = configuredApiUrl();
    if (envApi && normalizeApiUrl(envApi) !== api) {
      throw new DomainError('memory_api_mismatch', 'API 地址与本机登录地址不一致');
    }
    accountIdentity ??= identity;
    return { auth, api, client: createApiClient({ baseUrl: api, storedDeviceProfile: auth,
      redirect: 'error', requestTimeoutMs: 12000 }) };
  }

  function projectContext(explicitProjectCode?: string) {
    const { auth } = authenticated();
    if (options.lockProject && options.projectCode && explicitProjectCode && explicitProjectCode !== options.projectCode) {
      throw new DomainError('agent_project_scope_mismatch', '该连接已固定项目，不能读取其他项目');
    }
    const selected = explicitProjectCode ?? options.projectCode;
    let context;
    try { context = memoryContext(12000, selected, auth, true); }
    catch (error) {
      if (defaultOwner && explicitProjectCode === undefined && error instanceof DomainError) {
        throw new DomainError('memory_binding_changed', '默认工作区或项目绑定已变化，请重启 Agent 工具连接');
      }
      if (error instanceof DomainError && error.code === 'project_binding_required') {
        throw new DomainError('project_selection_required', '当前连接未选择项目。' + selectionHelp);
      }
      throw error;
    }
    authenticated();
    if (explicitProjectCode === undefined) {
      if (defaultOwner && defaultOwner !== context.owner) throw new DomainError('memory_binding_changed', '默认工作区或项目绑定已变化，请重启 Agent 工具连接');
      defaultOwner ??= context.owner;
    }
    return context;
  }

  async function defaultProject() {
    let context;
    try { context = projectContext(); }
    catch (error) {
      if (!(error instanceof DomainError) || !['project_selection_required', 'project_binding_invalid', 'memory_api_mismatch'].includes(error.code)) throw error;
      return { projectCode: null, projectSelection: 'required' as const,
        ...(error.code === 'project_selection_required' ? {} : { defaultProjectIssue: error.code }) };
    }
    // Check only the selected project. Its identity and local binding must survive the round trip.
    const result = await context.client.request<unknown>('GET', '/projects/' + encodeURIComponent(context.projectCode));
    projectContext();
    if (!result.ok) {
      if (!['project_forbidden', 'project_archived', 'project_not_found'].includes(result.error.code)) {
        throw new DomainError(result.error.code, result.error.message);
      }
      return { projectCode: null, projectSelection: 'required' as const, defaultProjectIssue: result.error.code };
    }
    const project = result.data;
    if (!record(project) || (project.project_code ?? project.code) !== context.projectCode
      || (project.status !== 'active' && project.status !== 'archived')) {
      throw new DomainError('api_bad_response', '默认项目响应无效，请重新核对项目。');
    }
    if (project.status === 'archived') {
      return { projectCode: null, projectSelection: 'required' as const, defaultProjectIssue: 'project_archived' };
    }
    return { projectCode: context.projectCode, projectSelection: options.projectCode ? 'startup' as const : 'workspace' as const };
  }

  return {
    assertAccount() { authenticated(); },

    async runWorkspaceAction(name: string, input: unknown) {
      const { client } = authenticated();
      const result = await client.request('POST', '/agent/workspace-actions/' + encodeURIComponent(name), input);
      if (!result.ok && result.error.code === 'project_forbidden') {
        throw new DomainError(result.error.code, result.error.message + ' 请执行 tsp project list 核对项目编码和当前账号的角色。');
      }
      return valueOf(result);
    },

    projectContext,

    async getContext() {
      if (!readProfile()?.device_token && !accountIdentity) return { connected: false, loginRequired: true,
        projectCode: null, projectSelection: 'required' as const, nextStep: loginHelp + '然后调用 get_connection_context。' };
      const { auth, api, client } = authenticated();
      const user = valueOf(await client.request<unknown>('GET', '/auth/whoami'));
      authenticated();
      if (!record(user) || typeof user.user_code !== 'string') throw new DomainError('api_bad_response', '平台账号响应无效');
      if (user.user_code !== auth.user_code) throw new DomainError('memory_binding_changed', '登录凭据与账号记录不一致，请重新登录后重启工具连接');
      const selected = await defaultProject();
      const lockedOut = options.lockProject && !selected.projectCode;
      const recovery = lockedOut
        ? '固定项目不可访问或已归档。请向项目负责人核对权限和状态，或重新配置固定项目，然后重启 Agent 工具连接。'
        : (selected.projectCode === null && selected.defaultProjectIssue ? '当前默认项目不可用，请核对绑定和访问权限。' : '') + selectionHelp;
      return { connected: true, loginRequired: false, apiUrl: api,
        account: { userCode: user.user_code,
          ...(typeof user.account === 'string' ? { account: user.account } : {}),
          ...(typeof user.display_name === 'string' ? { displayName: user.display_name } : {}) },
        ...selected, projectParameter: 'projectCode',
        ...(!lockedOut && { firstRead: selected.projectCode
          ? { name: 'list_project_materials', arguments: { limit: 5 } } : { name: 'list_projects', arguments: {} } }),
        nextStep: knowledgeHelp + (selected.projectCode
          ? (options.lockProject ? '此连接已固定项目。' : '其他项目须显式传入 projectCode。') + '调用 list_project_materials 查看资料目录。'
          : recovery) };
    },

    async listProjects(input: unknown = {}) {
      const parsed = ListLocalAgentProjectsInput.safeParse(input);
      if (!parsed.success) throw new AgentToolInputError(parsed.error.message);
      const { offset, limit } = parsed.data;
      const query = parsed.data.query?.toLocaleLowerCase();
      const { client } = authenticated();
      const rows = valueOf(await client.request<unknown>('GET', '/projects'));
      authenticated();
      if (!Array.isArray(rows) || rows.some(row => !record(row))) throw new DomainError('api_bad_response', '平台项目列表响应无效');
      const items = rows.flatMap(row => {
        const code = typeof row.project_code === 'string' ? row.project_code : row.code;
        if (typeof code !== 'string' || !PublicCodeSchema.safeParse(code).success || row.status === 'archived') return [];
        if (options.lockProject && options.projectCode && code !== options.projectCode) return [];
        if (typeof row.name !== 'string' || row.name.length > 500) throw new DomainError('api_bad_response', '平台项目名称响应无效');
        return [{ projectCode: code, name: row.name,
          ...(typeof row.role === 'string' && ['owner', 'admin', 'member', 'viewer'].includes(row.role) ? { role: row.role } : {}),
          ...(typeof row.team_code === 'string' ? { teamCode: row.team_code } : {}),
          ...(typeof row.team_name === 'string' ? { teamName: row.team_name } : {}),
          ...(row.status === 'active' ? { status: row.status } : {}) }];
      }).filter(row => !query || [row.projectCode, row.name, row.teamName ?? ''].some(value => value.toLocaleLowerCase().includes(query)));
      return { ...agentDiscoveryPage(items, limit, offset),
        selection: options.lockProject ? '此连接仅可访问固定项目。如果未列出，请核对访问权限和项目状态。'
          : '仅用此列表匹配用户明确给出的项目；用户未说明且无默认项目时先询问，不能通过读取各项目内容来猜选。在后续项目工具参数中传入所选 projectCode；不会修改本机工作区绑定。' };
    },
  };
}
