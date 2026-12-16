import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import {
  createCodeUnderstandingUseCases, createMemberUseCases, createMemoryExperienceUseCases, createPluginUseCases, createProjectMaterialQueryUseCases,
  createProjectUseCases, createProjectUseCasesProject, createProjectWikiGraphUseCases, createPublicCode, createTaskService, createTaskWebDelivery,
  createTaskWebExecution, createTestingUseCases, createVerificationUseCases,
  findProjectByCode, findUserByCode, isProjectManager, readTaskWebWorkflow, resolveProjectAccess, type TaskWriteOrigin,
} from '@team-synergy/application';
import {
  ArtifactKindSchema, CodeGraphQuerySchema, MemoryBriefInput, MemoryDocumentReadInput, MemoryReadTurnOptions, MemoryReadTurnToolOptions, MemorySearchQuery, MemorySourcesInput,
  type ExperienceView, type MemoryReadTurnActionType,
  ExperienceOutcomeInput, ExperienceProposeInput, ExperienceSearchInput,
  ProfileSchema, ProjectMaterialGlobInput, ProjectMaterialGrepInput, ProjectMaterialListInput,
  RequiredTaskAcceptanceRefsSchema, StrictTaskAcceptanceSchema,
  ProjectMaterialReadInput, ProjectWikiGraphQueryInput, PublicCodeSchema, TaskAssignReviewCommandSchema, TaskCancelExecutionCommandSchema, TaskFinishReviewCommandSchema,
  TaskSourceSchema, TaskStartReviewCommandSchema, TaskStatusSchema, TaskSupplementEvidenceCommandSchema, type TaskWebDeliveryCommand,
  agentDiscoveryPage, agentWorkspaceActions, agentWorkspaceInputSchema, agentWorkspaceRoleAllows, extendAgentInputWith, ListAgentProjectsInput,
  normalizeMemoryReadTurnToolInput, pluginHosts, pluginScopes,
} from '@team-synergy/contracts';
import { collaborationTools, DomainError } from '@team-synergy/domain';
import { agentProjectAccess, canAccessPrivateChat, listProjectAgents } from './agent-identity.js';
import { runAgentCollaboration } from './agent-collaboration.js';
import { activeAgent, agentProjectIds, sendAgentMessage, replyAgentTask, pollAgentInbox, unreadAgentInboxCount } from './a2a-messaging.js';
import { schema, type Db } from '@team-synergy/persistence';
import type { CheckExperienceWrite, CheckTaskWrite, RemoteMcpGrant } from './remote-mcp-authorization.js';
import type { ExecuteWorkspaceAction } from './agent-workspace-actions.js';
import { runMemoryReadTurn } from './memory-read-turn.js';
import { runExperienceWrite } from './memory-experience-turn.js';
import { fingerprintRemoteMcpTools, remoteMcpRelease } from './remote-mcp-release.js';
import { readConnectorSkill, RemoteMcpToolModuleSchema, SearchRemoteMcpToolsInput, searchRemoteMcpTools, type RemoteMcpToolModule } from './remote-mcp-tool-catalog.js';
import { agentOutputBytes, taskContent, taskListContent } from './remote-mcp-output.js';

export type RemoteMcpRequest = (options: { method: 'GET' | 'POST'; url: string; projectCode: string; payload?: object }) => Promise<unknown>;

type ProjectActor = { projectCode: string; principalCode: string };

const empty = z.strictObject({});
const snapshot = z.int().min(0).max(2147483647);
const taskCode = z.strictObject({ task_code: PublicCodeSchema });
const contentCursor = z.string().regex(/^[0-9a-f]{64}:[1-9]\d{0,9}$/).optional().describe('长正文按原条件续读时传回 next_cursor。');
const getTask = taskCode.extend({ content_cursor: contentCursor });
const withContentCursor = extendAgentInputWith({ content_cursor: contentCursor });
const withDefectOutput = extendAgentInputWith({ response_format: z.literal('mcp'), content_cursor: contentCursor });
const taskAction = taskCode.extend({ base_snapshot: snapshot });
const taskCancel = TaskCancelExecutionCommandSchema.omit({ action: true }).extend(taskCode.shape);
const taskSupplement = TaskSupplementEvidenceCommandSchema.omit({ action: true }).extend(taskCode.shape);
const taskReviewAssign = TaskAssignReviewCommandSchema.omit({ action: true }).extend(taskCode.shape);
const taskReviewStart = TaskStartReviewCommandSchema.omit({ action: true }).extend(taskCode.shape);
const taskReviewFinish = TaskFinishReviewCommandSchema.omit({ action: true }).extend(taskCode.shape);
const managerTaskTools = new Set(['assign_task', 'assign_task_review', 'cancel_task', 'close_task']);
const text = (max: number) => z.string().trim().min(1).max(max);
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const httpsUrl = z.url({ protocol: /^https$/ }).max(2048).refine(value => {
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}, '请输入不含账户密码的 HTTPS 链接');

const projectSelector = PublicCodeSchema.describe('目标项目编码，使用 list_projects 返回的 projectCode。');
const explicitProject = extendAgentInputWith({ projectCode: projectSelector });
const optionalProject = extendAgentInputWith({ projectCode: projectSelector.optional() });
const optionalTurn = extendAgentInputWith(MemoryReadTurnToolOptions.shape);
const requiredTurn = extendAgentInputWith(MemoryReadTurnOptions.shape);
const finishTurn = extendAgentInputWith(MemoryReadTurnOptions.required({ receipt: true }).shape);
const strictMaterialRead = z.strictObject({ sourceCitation: PublicCodeSchema,
  offset: ProjectMaterialReadInput.shape.offset, limit: ProjectMaterialReadInput.shape.limit });
const strictMemorySearch = MemorySearchQuery.safeExtend({ scope: MemoryBriefInput.shape.scope });
const strictMemorySources = MemorySourcesInput.safeExtend({ scope: MemoryBriefInput.shape.scope, sources: z.array(PublicCodeSchema).length(1) });
const finishRead = z.strictObject({ reason: z.enum(['sufficient', 'clarify']) });
const projectScope = z.literal('project');
const personalScope = z.literal('personal');
const bothScopes = z.enum(['personal', 'project']);
const projectRecall = ExperienceSearchInput.safeExtend({ scope: projectScope });
const bothRecall = ExperienceSearchInput.safeExtend({ scope: bothScopes });
const experienceInputs = (scope: typeof projectScope | typeof personalScope | typeof bothScopes) => ({
  propose: ExperienceProposeInput.safeExtend({ scope }),
  outcome: ExperienceOutcomeInput.safeExtend({ scope }),
});
const projectInputs = experienceInputs(projectScope);
const personalInputs = experienceInputs(personalScope);
const bothInputs = experienceInputs(bothScopes);

const connectorSkill = z.strictObject({ module: RemoteMcpToolModuleSchema.optional(), projectCode: projectSelector.optional() });
const connectionContext = z.strictObject({
  projectCode: projectSelector.optional(),
  knownToolsetRevision: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('此连接上一次返回的工具目录版本。'),
});
const pluginList = z.strictObject({
  scope: z.enum(pluginScopes), host: z.enum(pluginHosts).optional(), projectCode: projectSelector.optional(),
  q: text(200).optional(), cursor: PublicCodeSchema.optional().describe('上一页返回的 nextCursor。'),
  limit: z.int().min(1).max(200).optional().describe('每页条数，默认 50。'),
}).refine(input => (input.scope === 'project') === (input.projectCode !== undefined), {
  path: ['projectCode'], message: '仅项目范围需要指定 projectCode，且必须明确提供。',
});
const testCaseList = z.strictObject({ query: text(200).optional() });
const taskList = z.strictObject({
  requirementCode: PublicCodeSchema.optional(),
  status: TaskStatusSchema.optional(), mine: z.boolean().optional(), limit: z.int().min(1).max(50).default(20), offset: snapshot.default(0),
});
const taskAssign = taskAction.extend({ assignee_principal_code: PublicCodeSchema });
const taskClaim = taskAction.extend({ workspace_url: httpsUrl, git_base: sha });

const taskDraft = z.strictObject({
  feature_code: PublicCodeSchema,
  title: text(240),
  brief: text(8000).optional(),
  profile: ProfileSchema.default('builder'),
  source: TaskSourceSchema.default('ad-hoc'),
  requirement_code: PublicCodeSchema.optional(),
  requirement_codes: z.array(PublicCodeSchema).max(50).optional(),
  defect_code: PublicCodeSchema.optional(),
  expected_round_code: PublicCodeSchema.nullish(),
  acceptance: StrictTaskAcceptanceSchema,
  depends_on_codes: z.array(PublicCodeSchema).max(30).optional(),
  idempotency_key: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
});
const taskSubmit = taskAction.extend({
  run_code: PublicCodeSchema,
  artifact: z.strictObject({ kind: ArtifactKindSchema, uri: httpsUrl, content_hash: sha }),
  evidence: z.strictObject({
    result: z.literal('pass'),
    acceptance_refs: RequiredTaskAcceptanceRefsSchema,
    command: text(2000).optional(),
    summary: text(4000),
  }),
});

const testRun = taskCode.extend({
  title: text(512),
  environment: text(4096),
  tested_version: text(512),
  commit_sha: sha.optional(),
  notes_markdown: text(8000).optional(),
  asset_refs: z.array(z.strictObject({ asset_code: PublicCodeSchema, revision: snapshot.min(1) })).max(20).optional(),
  results: z.array(z.strictObject({
    case_code: PublicCodeSchema,
    case_revision: snapshot.min(1),
    result: z.enum(['not_run', 'pass', 'fail', 'blocked', 'skipped']),
    actual_result: text(4000).optional(),
    notes: text(4000).optional(),
    report_urls: z.array(httpsUrl).max(5).optional(),
  })).min(1).max(20),
});

function dataOf<T>(result: unknown): T {
  if (!result || typeof result !== 'object' || !('ok' in result)) {
    throw new DomainError('connector_service_unavailable', '项目服务暂时不可用');
  }
  if (result.ok === true && 'data' in result) return result.data as T;
  if ('error' in result && result.error && typeof result.error === 'object' &&
      'code' in result.error && typeof result.error.code === 'string' &&
      'message' in result.error && typeof result.error.message === 'string' && result.error.code !== 'internal_error') {
    throw new DomainError(result.error.code, result.error.message);
  }
  throw new DomainError('connector_service_unavailable', '项目服务暂时不可用');
}

function workspaceWriteReceipt(result: unknown) {
  // A completed mutation must remain a success even when its response includes long revision history.
  const identifiers = result && typeof result === 'object' ? Object.fromEntries(Object.entries(result).filter(([key, value]) =>
    ((key === 'code' || /_code$/.test(key)) && PublicCodeSchema.safeParse(value).success) ||
    (['revision', 'current_revision', 'lead_revision', 'base_snapshot'].includes(key) && Number.isSafeInteger(value)))) : {};
  return { applied: true, resultOmitted: true, ...identifiers, nextStep: '已保存。请读取目标对象或查看最新修订，无需重复提交。' };
}

function capability<S extends z.ZodType>(
  module: RemoteMcpToolModule,
  name: string,
  description: string,
  schema: S,
  action: (args: z.output<S>) => Promise<unknown>,
  write?: { idempotentHint: boolean; destructiveHint?: boolean },
  writesInput?: (args: z.output<S>) => boolean,
) {
  return {
    module, name, description, schema,
    annotations: { readOnlyHint: write === undefined, destructiveHint: false, ...write },
    async execute(args: unknown) {
      const parsed = schema.safeParse(args ?? {});
      if (!parsed.success) throw new DomainError('validation_failed', parsed.error.issues.map(issue =>
        `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; '));
      const result = await action(parsed.data);
      // The inbox bounds its page while locking and acknowledging the returned messages.
      // A single valid message can exceed 128 KB across its independently budgeted fields.
      if (name !== 'poll_agent_inbox' && Buffer.byteLength(JSON.stringify(result) ?? '', 'utf8') > agentOutputBytes) {
        if (write && (!writesInput || writesInput(parsed.data))) return workspaceWriteReceipt(result);
        // A read can be requested again with a smaller page.
        throw new DomainError('agent_output_too_large', '结果超过 128 KB，请缩小查询范围或分页读取');
      }
      return result;
    },
  };
}

const projectCollaboration = collaborationTools.agent_collaboration;
const explicitCollaborationProject = projectCollaboration.schema.required({ projectCode: true });

export function collaborationCapabilities(db: Db, grant: RemoteMcpGrant) {
  const { list_project_agents: list, send_agent_message: send, poll_agent_inbox: poll, reply_agent_task: reply } = collaborationTools;
  return [
    capability('projects', 'list_project_agents', list.description, list.schema, async ({ projectCode, ...page }) => {
      const project = projectCode ?? grant.projectCode;
      if (!project) throw new DomainError('connector_project_required', '请选择项目');
      return listProjectAgents(db, grant, project, page);
    }),
    capability('tasks', 'send_agent_message', send.description, send.schema, args => sendAgentMessage(db, grant, args), { idempotentHint: false }),
    capability('tasks', 'poll_agent_inbox', poll.description, poll.schema, args => pollAgentInbox(db, grant, args), { idempotentHint: false }),
    capability('tasks', 'reply_agent_task', reply.description, reply.schema, args => replyAgentTask(db, grant, args), { idempotentHint: false }),
    ...(grant.agentCode && (grant.credentialKind === 'derived' || grant.credentialKind === 'grant') ? [
      capability('tasks', 'agent_collaboration', projectCollaboration.description,
        grant.projectCode ? projectCollaboration.schema : explicitCollaborationProject,
        args => runAgentCollaboration(db, grant, args), { idempotentHint: true }, ({ command }) => 'idempotency_key' in command),
    ] : []),
  ].filter(tool => grant.backgroundExecutor ? ['poll_agent_inbox', 'reply_agent_task'].includes(tool.name) :
    !grant.managedScope?.read_only || tool.name === 'list_project_agents');
}

export function remoteMcpTools(db: Db, grant: RemoteMcpGrant, request: RemoteMcpRequest, webOrigin: string,
  executeWorkspace?: ExecuteWorkspaceAction, captureEnabled = false, checkExperienceWrite?: CheckExperienceWrite, requireTurn = false,
  checkTaskWrite?: CheckTaskWrite) {
  const accountScoped = grant.projectCode === null;
  const webUrl = (projectCode: string, path: string) => new URL('/projects/' + projectCode + path, webOrigin).href;
  function artifactUrl(projectCode: string, uri: string) {
    const execution = /^tsp:test-execution\/([0-9A-HJKMNP-TV-Z]{20})$/.exec(uri);
    if (execution) return webUrl(projectCode, '/testing?tab=executions&item=' + execution[1]);
    const asset = /^tsp:test-asset\/([0-9A-HJKMNP-TV-Z]{20})@([1-9]\d*)$/.exec(uri);
    if (asset && Number.isSafeInteger(Number(asset[2]))) return webUrl(projectCode, '/testing?tab=assets&item=' + asset[1] + '&revision=' + asset[2]);
    return httpsUrl.safeParse(uri).success ? uri : null;
  }
  const tasks = createTaskService(db);
  const execution = createTaskWebExecution(db);
  const delivery = createTaskWebDelivery(db);
  const verification = createVerificationUseCases(db);
  const projects = createProjectUseCases(db);
  const projectRegistry = createProjectUseCasesProject(db);
  const plugins = createPluginUseCases(db);
  const documents = createProjectMaterialQueryUseCases(db);
  const materialReadInput = requireTurn ? strictMaterialRead : ProjectMaterialReadInput;
  const experiences = createMemoryExperienceUseCases(db);
  const wikiGraph = createProjectWikiGraphUseCases(db);
  const code = createCodeUnderstandingUseCases(db);
  const testing = createTestingUseCases(db);

  async function currentPrincipal() {
    const principal = await findUserByCode(db, grant.principalCode);
    if (!principal || principal.status !== 'active' || principal.deleted_at || principal.pending_deletion || principal.must_change_password) {
      throw new DomainError('connector_account_forbidden', '当前账号无法使用此连接');
    }
    return principal;
  }

  async function projectAccess(projectCode: string, principal: Awaited<ReturnType<typeof currentPrincipal>>) {
    if (grant.agentCode) return agentProjectAccess(db, grant, projectCode);
    if (grant.projectCode && projectCode !== grant.projectCode) {
      throw new DomainError('connector_project_mismatch', '此连接只能使用原授权项目');
    }
    const project = await findProjectByCode(db, projectCode);
    const access = project?.status === 'active' ? await resolveProjectAccess(db, project.id, principal.id) : null;
    if (!project || !access) throw new DomainError('project_forbidden', '当前账号无法访问此项目');
    return { project, role: access.role };
  }

  function projectCapability<S extends z.ZodObject>(
    module: RemoteMcpToolModule, name: string, description: string, schema: S,
    action: (args: z.output<S>, actor: ProjectActor, allowTaskWrite: boolean) => Promise<unknown>,
    write?: { idempotentHint: boolean; destructiveHint?: boolean },
    authorizeWrite?: (args: z.output<S>, projectRole: string) => boolean,
  ) {
    const scoped = (accountScoped ? explicitProject : optionalProject)(schema);
    return capability(module, name, description, scoped, async (input) => {
      const { projectCode, ...params } = input as z.output<S> & { projectCode?: string };
      const target = projectCode ?? grant.projectCode;
      if (!target) throw new DomainError('connector_project_required', '请先确认项目，并在本次调用传入 projectCode');
      const principal = await currentPrincipal();
      const { project, role } = await projectAccess(target, principal);
      const allowTaskWrite = grant.allowTaskWrite && role !== 'viewer';
      if (write && !(authorizeWrite ? authorizeWrite(params as z.output<S>, role) : allowTaskWrite)) {
        throw new DomainError('project_forbidden', '当前项目权限不足，无法执行协作操作');
      }
      // The project parameter authorizes this call and never enters a downstream operation payload.
      return action(params as z.output<S>, { projectCode: project.code, principalCode: principal.code }, allowTaskWrite);
    }, write);
  }

  function memory(projectCode: string, scope: 'project' | 'personal', path: string, payload: object) {
    if (scope === 'personal' && !grant.allowPersonalMemory) {
      throw new DomainError('connector_personal_memory_forbidden', '当前连接未授权读取个人记忆');
    }
    return request({ method: 'POST', url: '/projects/' + projectCode + '/memory/' + path, projectCode, payload }).then(dataOf);
  }

  function turnCapability<S extends z.ZodObject>(
    module: RemoteMcpToolModule, name: string, description: string, schema: S,
    action: (args: z.output<S>, actor: ProjectActor, turn: z.output<typeof MemoryReadTurnOptions> | undefined) => Promise<unknown>,
    write?: { idempotentHint: boolean }, authorizeWrite?: (args: z.output<S>, projectRole: string) => boolean,
  ) {
    const input = (!requireTurn ? optionalTurn : name === 'finish_memory_read' ? finishTurn : requiredTurn)(schema);
    const help = requireTurn ? description + ' 顶层 goal 必填，续步沿用最新 receipt。' : description;
    return projectCapability(module, name, help, input, async (raw, actor) => {
      const parsed = normalizeMemoryReadTurnToolInput(raw);
      if (!parsed.ok) throw new DomainError('invalid_request', parsed.error);
      return action(parsed.args as z.output<S>, actor, parsed.turn);
    }, write, authorizeWrite ? (raw, role) => authorizeWrite(raw as z.output<S>, role) : undefined);
  }

  function readTurn(actor: ProjectActor, turn: z.output<typeof MemoryReadTurnOptions>, action: MemoryReadTurnActionType) {
    if ('scope' in action && action.scope === 'personal' && !grant.allowPersonalMemory) {
      throw new DomainError('connector_personal_memory_forbidden', '当前连接未授权读取个人记忆');
    }
    return runMemoryReadTurn(db, actor, `mcp:${grant.connectionCode}`, grant.allowPersonalMemory, { ...turn, action });
  }

  async function assertProjectObject(projectCode: string, kind: 'task' | 'feature', objectCode: string) {
    const features = schema.features;
    const projectsTable = schema.projects;
    const joinConditions = and(eq(projectsTable.code, projectCode), eq(projectsTable.status, 'active'));
    const match = kind === 'task'
      ? await db.select({ id: schema.tasks.id }).from(schema.tasks)
        .innerJoin(features, eq(features.id, schema.tasks.feature_id))
        .innerJoin(projectsTable, eq(projectsTable.id, features.project_id))
        .where(and(eq(schema.tasks.code, objectCode), joinConditions)).limit(1)
      : await db.select({ id: features.id }).from(features)
        .innerJoin(projectsTable, eq(projectsTable.id, features.project_id))
        .where(and(eq(features.code, objectCode), joinConditions)).limit(1);
    if (!match.length) throw new DomainError('connector_object_not_found', '当前连接授权的项目中没有此记录');
  }

  function withTaskLink<T extends object>(projectCode: string, value: T) {
    const code = 'task_code' in value && typeof value.task_code === 'string' ? value.task_code : undefined;
    return { ...value, projectCode, url: webUrl(projectCode, '/board' + (code ? '?task=' + encodeURIComponent(code) : '')) };
  }

  function taskWriteOrigin(actor: ProjectActor): TaskWriteOrigin {
    if (!checkTaskWrite) throw new DomainError('connector_task_write_forbidden', '任务写入需要有效的连接授权。');
    return { source: 'mcp', authorize: (tx, scope) => checkTaskWrite(tx, actor, scope) };
  }

  async function writeDelivery(actor: ProjectActor, taskCode: string, command: TaskWebDeliveryCommand) {
    await assertProjectObject(actor.projectCode, 'task', taskCode);
    const result = await delivery.apply(taskCode, actor.principalCode, command, taskWriteOrigin(actor));
    return withTaskLink(actor.projectCode, result);
  }

  const workspace = agentWorkspaceActions
    .filter(action => (action.scope !== 'account' || (accountScoped && !grant.agentCode)) &&
      ((action.scope === 'project' && action.method === 'GET' && !action.requiresWorkspacePermission) || grant.allowWorkspaceWrite))
    .map(action => {
      const schema = agentWorkspaceInputSchema(action, grant.projectCode);
      const defects = action.name === 'list_project_defects';
      const help = defects ? action.description + ' 每页默认 50 条。summary_only 时去掉 offset，传单个 defect_code。partial 时将 next_cursor 传给 content_cursor，按顺序拼接 content_json。' : action.description;
      const tool = capability(action.module, action.name, help, defects ? withContentCursor(schema) : schema, async input => {
        if (!executeWorkspace) throw new DomainError('agent_action_unavailable', '平台动作暂时不可用');
        if (grant.agentCode) {
          const target = input.projectCode ?? grant.projectCode;
          if (typeof target !== 'string') throw new DomainError('connector_project_required', '请选择项目');
          await agentProjectAccess(db, { ...grant, allowTaskWrite: Boolean(grant.allowWorkspaceWrite) }, target, action.method !== 'GET');
        }
        if (defects) {
          if (input.content_cursor && !input.defect_code) throw new DomainError('validation_failed', '续读时请提供原缺陷的 defect_code。');
          // Select the bounded representation inside the verified workspace action.
          // The shared CLI action and the public tool schema do not expose this switch.
          return dataOf(await executeWorkspace({ ...action, schema: withDefectOutput(action.schema) },
            { limit: 50, ...input, response_format: 'mcp' }, grant));
        }
        return dataOf(await executeWorkspace(action, input, grant));
      }, action.method === 'GET' ? undefined : { idempotentHint: false, destructiveHint: action.destructive ?? false });
      return { action, tool };
    });

  const collaboration = grant.agentCode ? collaborationCapabilities(db, grant) : [];
  const read = [
    ...collaboration,
    capability('projects', 'read_connector_skill', '读取内置 Connector 技能。空参数返回入门流程，传 module 查看模块用法。提供 projectCode 可按当前项目角色筛选工具章节。',
      connectorSkill,
      async ({ module, projectCode }): ReturnType<typeof readConnectorSkill> => readConnectorSkill(await visibleTools(projectCode), module)),
    capability('projects', 'get_connection_context', '查看当前账号、连接授权、服务版本和工具目录版本。传入 knownToolsetRevision 可核对已有目录是否变化。用 list_projects 定位项目，用本连接的 search_tools 查工具。传入 projectCode 可核对项目权限。',
      connectionContext, async ({ projectCode, knownToolsetRevision }) => {
      const principal = await currentPrincipal();
      const toolsetRevision = fingerprintRemoteMcpTools(tools, grant.allowPersonalMemory);
      const toolsetChanged = knownToolsetRevision === undefined ? null : knownToolsetRevision !== toolsetRevision;
      const refresh = toolsetChanged ? '请先用 tools/list 刷新此连接。' : '';
      const target = projectCode ?? grant.projectCode;
      const identity = {
        ...(grant.agentCode ? { agentCode: grant.agentCode, agentProfile: grant.agentProfile,
          collaboration: {
            privateChat: canAccessPrivateChat(grant),
            automaticOnly: !grant.managedScope?.read_only,
            includePrivate: grant.credentialKind === 'derived' && canAccessPrivateChat(grant),
            ...(target && !grant.backgroundExecutor ? { directory: { name: 'list_project_agents', arguments: { projectCode: target } } } : {}),
            ...(target && collaboration.some(tool => tool.name === 'agent_collaboration') ? {
              sessions: { name: 'agent_collaboration', arguments: { projectCode: target, command: { action: 'list' } } },
            } : {}),
          },
          ...(!grant.managedScope?.read_only && {
            unreadInboxCount: await unreadAgentInboxCount(db, grant),
            inboxSseUrl: new URL('/api/a2a/agents/' + grant.agentCode + '/inbox/events', webOrigin).href,
          }) } : {}),
        userCode: principal.code, account: principal.account, displayName: principal.display_name,
        connectionScope: accountScoped ? 'account' : 'project',
        allowPersonalMemory: grant.allowPersonalMemory, allowTaskWrite: grant.allowTaskWrite,
        allowPersonalExperienceWrite: grant.allowPersonalMemory && grant.allowPersonalExperienceWrite === true,
        allowProjectExperienceWrite: grant.allowProjectExperienceWrite === true,
        allowPersonalPlugins: accountScoped && grant.allowPersonalPlugins === true,
        allowWorkspaceWrite: grant.allowWorkspaceWrite === true,
        connector: { ...remoteMcpRelease(), toolsetRevision, toolsetChanged },
        ...(toolsetChanged ? { toolsetNextStep: '重新列出此连接的工具（tools/list）。如果宿主缓存了工具列表，请在宿主刷新此连接。' } : {}),
      };
      if (!target) return { ...identity, projectCode: null, projectSelection: grant.agentCode ? 'optional' : 'required',
        firstRead: { name: 'list_projects', arguments: {} },
        nextStep: refresh + (grant.agentCode
          ? '先核对账号与 agentCode。私聊只限本账号的另一个分身，无需指定项目。参与项目协作时，先用 list_projects 选择已共享的项目，再带 projectCode 调用 get_connection_context 核对身份。'
          : '在本连接调用 list_projects，按团队和项目名确认目标。将 projectCode 传给 get_connection_context 查看第一项只读操作，或用 search_tools 查找工具。项目不明确时先确认。') };
      const { project, role } = await projectAccess(target, principal);
      if (grant.backgroundExecutor) return { ...identity, projectCode: project.code, projectName: project.name,
        projectSelection: 'connector', role, nextStep: '后台执行器仅可自动领取已授权的只读咨询和提交匹配的答复。' };
      const canReadBrief = executeWorkspace && workspace.some(({ action }) =>
        action.name === 'get_project_delivery_brief' && agentWorkspaceRoleAllows(action, role));
      return { ...identity, projectCode: project.code, projectName: project.name, projectSelection: accountScoped ? 'explicit' : 'connector',
        firstRead: canReadBrief ? { name: 'get_project_delivery_brief', arguments: { projectCode: project.code } }
          : { name: 'list_tasks', arguments: { projectCode: project.code, mine: true, limit: 5 } },
        nextStep: refresh + (canReadBrief ? '调用 get_project_delivery_brief 查看交付进度和我的执行、验收与管理待办。' : '调用 list_tasks 查看分派给我的任务。') +
          (grant.agentCode ? '协作前可用 list_project_agents 查看本项目的分身。' : '') +
          (grant.managedScope?.private_chat ? '给本人其他分身发私聊时指定 visibility="private" 并省略 projectCode。收取和回复私聊时传 include_private=true。' : '') +
          '如工具不可见，请在本连接用 search_tools 和当前 projectCode 核对权限。',
        role, allowTaskWrite: grant.allowTaskWrite && role !== 'viewer', allowWorkspaceWrite: grant.allowWorkspaceWrite === true && role !== 'viewer',
        allowProjectExperienceWrite: grant.allowProjectExperienceWrite === true && role !== 'viewer',
        canAssign: grant.allowTaskWrite && isProjectManager(role), projectUrl: webUrl(project.code, '/overview') };
    }),
    capability('projects', 'list_projects', '查找此连接可访问的项目，返回各项目的 projectCode 和协作权限。选定项目后，调用本连接的 search_tools 查找后续工作所需工具。',
      ListAgentProjectsInput, async ({ query, limit, offset }) => {
      const principal = await currentPrincipal();
      const projects = await projectRegistry.listProjects(principal.code);
      const allowedIds = grant.agentCode ? await agentProjectIds(db, await activeAgent(db, grant.agentCode, principal.code), grant.projectCode) : null;
      const allowed = allowedIds ? new Set((await db.select({ code: schema.projects.code }).from(schema.projects)
        .where(inArray(schema.projects.id, allowedIds))).map(project => project.code)) : null;
      const sought = query?.toLocaleLowerCase();
      const visible = projects.filter(row => row.status === 'active' && (!allowed || allowed.has(row.project_code)) &&
        (!grant.projectCode || row.project_code === grant.projectCode));
      const matches = sought ? visible.filter(row => [row.project_code, row.name, row.team_name]
        .some(value => value.toLocaleLowerCase().includes(sought))) : visible;
      const { items: rows, ...page } = agentDiscoveryPage(matches, limit, offset);
      const items = rows.map(row => ({
        projectCode: row.project_code, name: row.name, teamCode: row.team_code, teamName: row.team_name,
        role: row.role, status: row.status, allowTaskWrite: grant.allowTaskWrite && row.capabilities.write,
        canAssign: grant.allowTaskWrite && isProjectManager(row.role), projectUrl: webUrl(row.project_code, '/overview'),
      }));
      let nextStep: string;
      if (!visible.length && !accountScoped) {
        nextStep = '此连接原授权的项目当前不可用。请核对项目状态和访问权限。' +
          (grant.agentCode ? '请在「我的 Agent」确认分身仍共享到该项目。' : '') + '如需使用其他项目，请重新授权。';
      } else if (!visible.length && grant.agentCode) {
        nextStep = '当前分身没有可访问的共享项目。请在网页「我的 Agent」核对分身和共享项目，确认本人有项目访问权限后重新调用 list_projects。';
      } else if (!visible.length) {
        nextStep = '当前账号没有可访问的项目。请在网页「团队与项目」选择已有团队或创建团队，再新建项目。也可以请负责人将你加入已有项目。完成后重新调用 list_projects。\n' +
          new URL('/teams', webOrigin).href;
      } else {
        const scope = accountScoped ? '' : '此连接仅授权一个项目。';
        if (!matches.length) nextStep = scope + '没有匹配的项目。请省略 query 和 offset，重新调用 list_projects 查看可访问的项目。';
        else if (!items.length) nextStep = scope + '已超出最后一页。请保留查询条件，省略 offset，重新调用 list_projects 查看第一页。';
        else nextStep = scope + '确认项目后，将 projectCode 传给 get_connection_context 查看第一项只读操作，或传给 search_tools 查找所需工具。';
      }
      return { items, ...page, nextStep };
    }),
    capability('skills', 'list_agent_plugins', '只读发现已发布插件。scope 选 platform、personal 或 project，项目范围须显式指定 projectCode。可按 Agent 宿主筛选。详情与下载从返回的平台链接访问。',
      pluginList, async ({ scope, host, projectCode, q, cursor, limit }) => {
        if (!accountScoped && scope !== 'project') {
          throw new DomainError('connector_project_mismatch', '此连接只能查看原授权项目的插件。');
        }
        if (scope === 'personal' && !grant.allowPersonalPlugins) {
          throw new DomainError('connector_personal_plugins_forbidden', '此连接未获授权查看个人插件清单。');
        }
        const principal = await currentPrincipal();
        if (projectCode) await projectAccess(projectCode, principal);
        const page = await plugins.list({ principalCode: principal.code, scope, projectCode, host, q,
          cursor, limit, publishedOnly: true });
        const items = page.items.flatMap(item => {
          const release = item.release;
          if (item.archived || release?.status !== 'published') return [];
          const targets = release.targets.filter(target => !host || target.host === host);
          const hasGenericSource = item.kind === 'virtual' && !!release.source_url;
          if (!targets.length && !hasGenericSource) return [];
          const detail = new URL('/agent/plugins', webOrigin);
          detail.searchParams.set('plugin', item.code);
          detail.searchParams.set('view', scope === 'personal' ? 'my' : scope === 'platform' ? 'market' : 'project');
          if (projectCode) detail.searchParams.set('project', projectCode);
          detail.searchParams.set('revision', String(release.revision));
          return [{
            code: item.code, scope_type: item.scope_type, kind: item.kind, revision: release.revision,
            name: release.name, version: release.version, description: release.description, license: release.license,
            has_generic_source: hasGenericSource,
            targets: targets.map(({ host, host_version, verified, filename, sha256, size_bytes }) => ({
              host, host_version, verified, filename, sha256, size_bytes,
            })),
            url: detail.href,
          }];
        });
        return { items, nextCursor: page.next_cursor };
      }),
    projectCapability('materials', 'list_project_materials', '列出项目、需求、架构及长期测试资料的虚拟路径、版本和引用。query 匹配标题、路径、摘要。全文用 grep_project_materials。', ProjectMaterialListInput,
      async (args, actor) => dataOf(await documents.list({ ...actor, ...args }))),
    projectCapability('materials', 'glob_project_materials', '用 Glob 模式查找项目资料虚拟路径；例如 **/*.md。', ProjectMaterialGlobInput,
      async (args, actor) => dataOf(await documents.glob({ ...actor, ...args }))),
    projectCapability('materials', 'grep_project_materials', '在项目资料正文检索关键字，得到版本、引用及命中行。默认字面匹配，多词择一需指定 regex。', ProjectMaterialGrepInput,
      async (args, actor) => dataOf(await documents.grep({ ...actor, ...args }))),
    turnCapability('materials', 'query_project_wiki_graph', requireTurn
      ? '查询项目资料与共享记忆的 Wiki 关联知识图谱（1~2 跳正反向关联、业务证据与人工关联边）。传 path、sourceCitation、nodeKey 或 query 定位锚点；默认仅遍历横向逻辑关联边，不依赖向量检索。'
      : '查询项目资料与共享记忆的 Wiki 关联知识图谱（1~2 跳正反向关联、业务证据与人工关联边）。传 path、sourceCitation、nodeKey 或 query 定位锚点；默认仅遍历横向逻辑关联边，不依赖向量检索。轮次中可传 goal 与最新 receipt。', ProjectWikiGraphQueryInput,
      async (args, actor, turn) => turn ? readTurn(actor, turn, { kind: 'wiki_graph', ...args }) : wikiGraph.queryProjectGraph({ ...actor, ...args })),
    turnCapability('materials', 'read_project_material', requireTurn
      ? '按精确修订 sourceCitation 读取当前原文，用 offset、limit 按 UTF-16 字符分页。'
      : '用来源、虚拟路径或对象读取原文。轮次中用 sourceCitation 和字符分页读取当前修订，传 goal 和最新 receipt。', materialReadInput,
      async (args, actor, turn) => {
        if (!turn) return dataOf(await documents.read({ ...actor, ...args }));
        if (!args.sourceCitation || ('startLine' in args && args.startLine !== undefined) || ('endLine' in args && args.endLine !== undefined)) {
          throw new DomainError('invalid_request', '轮次中请提供来源修订编码，按字符位置分页。');
        }
        return readTurn(actor, turn, { kind: 'material', source: args.sourceCitation, offset: args.offset, limit: args.limit });
      }),
    turnCapability('memory', 'search_memory', '检索项目讨论、决定和资料。开始轮次时传 goal 和 scope，继续时再传 receipt。查本人格式偏好用 scope=personal。',
      requireTurn ? strictMemorySearch : MemorySearchQuery,
      async (args, actor, turn) => {
        if (turn && !args.scope) throw new DomainError('invalid_request', '轮次检索须传 scope。查项目用 project，查本人偏好用 personal。');
        const scope = args.scope ?? 'project';
        return turn ? readTurn(actor, turn, { ...args, kind: 'search', scope }) : memory(actor.projectCode, scope, 'search', { ...args, scope });
      }),
    turnCapability('memory', 'read_memory_brief', '查项目近况用 scope=project。查本人格式偏好用 scope=personal 和 goal=format。继续轮次时带上 goal 和最新 receipt。', MemoryBriefInput,
      async (args, actor, turn) => turn ? readTurn(actor, turn, { kind: 'brief', scope: args.scope }) : memory(actor.projectCode, args.scope, 'brief', args)),
    turnCapability('memory', 'read_memory_sources', '按来源编码查原件。轮次中传 goal、与检索一致的 scope、最新 receipt，每步核验一个来源，项目资料会直接展开正文首页。',
      requireTurn ? strictMemorySources : MemorySourcesInput,
      async (args, actor, turn) => {
        if (turn && !args.scope) throw new DomainError('invalid_request', '来源回读须传与检索一致的 scope，取值为 project 或 personal。');
        const scope = args.scope ?? 'project';
        if (!turn) return memory(actor.projectCode, scope, 'sources', { ...args, scope });
        if (args.sources.length !== 1 || !args.sources[0]) throw new DomainError('invalid_request', '轮次中每步核验一个明确来源。');
        return readTurn(actor, turn, { kind: 'source', source: args.sources[0], scope });
      }),
    turnCapability('memory', 'finish_memory_read', '用原 goal 和最新 receipt 结束读取轮次。证据充分用 sufficient，需澄清用 clarify。', finishRead, async ({ reason }, actor, turn) => {
      if (!turn?.receipt) throw new DomainError('invalid_request', '结束轮次请传同一轮的 goal 和最新 receipt。');
      return readTurn(actor, turn, { kind: 'finish', reason });
    }),
    ...(requireTurn ? [] : [projectCapability('memory', 'read_memory_document', '阅读记忆引用的项目文档修订，可按位置或关键词分页。', MemoryDocumentReadInput,
      async (args, actor) => memory(actor.projectCode, 'project', 'documents/read', args))]),
    turnCapability('memory', 'recall_experiences', '按系统、版本和现象查询适用经验。查本人经验用 scope=personal。继续轮次时传 goal 和最新 receipt。',
      grant.allowPersonalMemory ? bothRecall : projectRecall,
      async (args, actor, turn) => turn ? readTurn(actor, turn, { kind: 'experiences', ...args }) : experiences.search({ ...args, ...actor })),
    projectCapability('code', 'read_code_catalog', '查当前项目的仓库、已发布分析和代码视图。项目角色决定可用的分析结果。', empty,
      async (_, actor) => dataOf(await code.context(actor))),
    projectCapability('code', 'query_code_graph', '在固定版本的 UA 或 CodeGraph 查询符号、依赖和源代码证据。先用 read_code_catalog 定位范围。', CodeGraphQuerySchema,
      async (args, actor) => dataOf(await code.graph({ ...actor, input: args }))),
    projectCapability('tasks', 'list_project_features', '列出此项目的 Feature、所属模块和目标。创建草稿前使用明确的 Feature 编码。', empty,
      async (_, actor) => dataOf(await projects.listFeatures(actor))),
    projectCapability('tasks', 'list_tasks', '列出项目任务，可按关联需求、状态和本人分派筛选并分页。summary_only 时用 get_task 查完整约定。', taskList, async ({ requirementCode, status, mine, limit, offset }, actor) => {
      const page = await tasks.listTaskPage({ ...actor, activeProject: true, requirementCode, status, assignedTo: mine ? actor.principalCode : undefined, limit, offset });
      return taskListContent({ ...page, data: page.data.map(item => withTaskLink(actor.projectCode, item)) });
    }),
    projectCapability('tasks', 'get_task', '查任务约定、最新状态、验收项与执行记录，进入写操作前核对 base_snapshot。partial 时按 next_cursor 续读，拼接完整 content_json 再解析。', getTask, async ({ task_code, content_cursor }, actor) => {
      const result = await tasks.getTaskStatus(task_code, actor.principalCode, actor.projectCode);
      if (!result.ok) return dataOf(result);
      const item = result.data;
      return taskContent(withTaskLink(actor.projectCode, {
        task_code: item.task_code, feature_code: item.feature_code, requirement_code: item.requirement_code,
        requirement_codes: item.requirement_codes,
        linked_requirements: item.linked_requirements.map(({ requirement_code, title, revision, document_code, source_document_revision, document_source_changed }) =>
          ({ requirement_code, title, revision, document_code, source_document_revision, document_source_changed })),
        requirement_baseline_code: item.requirement_baseline_code, source_requirement_revision: item.source_requirement_revision,
        defect_code: item.defect_code, title: item.title, brief: item.brief, profile: item.profile, status: item.status,
        assignee_principal_code: item.assignee_principal_code, acceptance: item.acceptance, validation_seams: item.validation_seams,
        base_snapshot: item.base_snapshot,
        runs: item.runs.map(({ run_code, status, profile, principal_code, started_at, finished_at }) =>
          ({ run_code, status, profile, principal_code, started_at, finished_at })),
        evidences: item.evidences.map(({ evidence_code, run_code, type, acceptance_refs, result, summary, recorded_at, report_uri }) =>
          ({ evidence_code, run_code, type, acceptance_refs, result, summary, recorded_at, report_uri: httpsUrl.safeParse(report_uri).success ? report_uri : null })),
        artifacts: item.artifacts.map(({ artifact_code, run_code, kind, title, content_hash, uri }) =>
          ({ artifact_code, run_code, kind, title, content_hash, uri: artifactUrl(actor.projectCode, uri) })),
      }), content_cursor);
    }),
    projectCapability('tasks', 'get_task_workflow', '查任务当前快照、Run、取消所需确认、交付版本与验收资格。needs_evidence 时查 delivery 下的 review_reason、review_report_uri、review_acceptance_refs，按 review_evidence_code 对照 get_task 的证据。partial 时用同一工具按 next_cursor 续读并拼接 content_json。', getTask, async ({ task_code, content_cursor }, actor, allowTaskWrite) => {
      const { execution: executionView, delivery: deliveryView, status, base_snapshot } =
        await readTaskWebWorkflow(db, task_code, actor.principalCode, actor.projectCode);
      const writable = allowTaskWrite && deliveryView.reason !== 'project_forbidden';
      return taskContent(withTaskLink(actor.projectCode, {
        task_code, status, base_snapshot, allowTaskWrite: writable,
        execution: writable ? executionView : {
          ...executionView, can_manage: false, can_release: false, can_recover: false, can_cancel: false, can_cancel_execution: false,
          recovery_requires_confirmation: false, cancellation_requires_confirmation: false,
        },
        delivery: {
          ...deliveryView, submission_uri: deliveryView.submission_uri && artifactUrl(actor.projectCode, deliveryView.submission_uri),
          ...(writable ? {} : { can_record_delivery: false, can_assign_review: false, can_start_review: false, can_finish_review: false, can_return_review: false }),
        },
      }), content_cursor);
    }),
    projectCapability('projects', 'list_project_members', '查当前项目成员编码、显示名称和角色，供分派时匹配对象。', empty, async (_, actor) => {
      const members = await createMemberUseCases(db).listMembers(actor.projectCode, actor.principalCode);
      return members.map(({ user_code, display_name, role }) => ({ user_code, display_name, role }));
    }),
    projectCapability('testing', 'list_test_cases', '查看当前项目测试用例和当前修订，填写实际测试执行记录前核对用例步骤。', testCaseList, async (args, actor) =>
      dataOf(await testing.listCases({ ...actor, ...args }))),
  ];

  const connectionCode = grant.allowTaskWrite ? PublicCodeSchema.parse(grant.connectionCode) : null;
  const write = connectionCode ? [
    projectCapability('tasks', 'create_task_draft', '创建任务草稿，提供功能编码和可验证的验收项。缺陷修复任务先用 list_project_defects 读取缺陷，将 round_code 原样传给 expected_round_code（首次为 null）。超时重试时复用幂等键和相同内容。', taskDraft, async (args, actor) => {
      await assertProjectObject(actor.projectCode, 'feature', args.feature_code);
      const result = await projects.createTask({
        principalCode: actor.principalCode, featureCode: args.feature_code, title: args.title, brief: args.brief,
        source: args.source, profile: args.profile, acceptance: args.acceptance, requirementCode: args.requirement_code,
        requirementCodes: args.requirement_codes,
        defectCode: args.defect_code, expectedRoundCode: args.expected_round_code,
        dependsOnCodes: args.depends_on_codes, idempotencyKey: args.idempotency_key,
      }, taskWriteOrigin(actor));
      return withTaskLink(actor.projectCode, dataOf<object>(result));
    }, { idempotentHint: true }),
    projectCapability('tasks', 'assign_task', '项目负责人或管理员可发布并分派草稿给指定成员，使用 get_task 返回的 base_snapshot。', taskAssign, async ({ task_code, assignee_principal_code, base_snapshot }, actor) => {
      await assertProjectObject(actor.projectCode, 'task', task_code);
      return withTaskLink(actor.projectCode, dataOf<object>(await tasks.assignTask({
        taskCode: task_code, principalCode: actor.principalCode, assigneePrincipalCode: assignee_principal_code, baseSnapshot: base_snapshot,
      }, taskWriteOrigin(actor))));
    }, { idempotentHint: false }),
    projectCapability('tasks', 'claim_task', '领取已分派给本人的 Builder 任务。仅当真实的外部执行工作区已就绪时提供其 HTTPS 工作区链接和 Git 基线提交。设备租约任务从本地执行入口领取。', taskClaim, async ({ task_code, base_snapshot, workspace_url, git_base }, actor) => {
      await assertProjectObject(actor.projectCode, 'task', task_code);
      return withTaskLink(actor.projectCode, dataOf<object>(await tasks.claimTask({
        taskCode: task_code, runCode: createPublicCode(), workspaceCode: createPublicCode(),
        principalCode: actor.principalCode, profile: 'builder', baseSnapshot: base_snapshot,
        workspacePath: workspace_url, gitBase: git_base, remoteConnectionCode: connectionCode,
      }, taskWriteOrigin(actor))));
    }, { idempotentHint: false }),
    projectCapability('tasks', 'submit_task_evidence', '提交当前连接领取的任务执行成果及真实通过的自测证明。提供可核验的 HTTPS 产物链接、内容哈希、验收项和结果摘要。提交后等待独立验收。', taskSubmit,
      async ({ task_code, run_code, base_snapshot, artifact, evidence }, actor) => {
        await assertProjectObject(actor.projectCode, 'task', task_code);
        return withTaskLink(actor.projectCode, dataOf<object>(await tasks.submitTask({
          taskCode: task_code, runCode: run_code, principalCode: actor.principalCode, baseSnapshot: base_snapshot,
          remoteConnectionCode: connectionCode,
          artifact: { kind: artifact.kind, uri: artifact.uri, contentHash: artifact.content_hash },
          evidence: { type: 'self_test', result: evidence.result, acceptanceRefs: evidence.acceptance_refs,
            command: evidence.command, summary: evidence.summary },
        }, taskWriteOrigin(actor))));
      }, { idempotentHint: false }),
    projectCapability('tasks', 'supplement_task_evidence', '执行人或管理者先用 get_task_workflow 核对 needs_evidence 和补证说明。仅原版本复测通过后补充证据，传最新快照、原交付编码、通过项和结果摘要。复测失败时请当前验收人核实后用 finish_task_review，选 result=return。', taskSupplement,
      ({ task_code, ...args }, actor) => writeDelivery(actor, task_code, { action: 'supplement_evidence', ...args }), { idempotentHint: false }),
    projectCapability('tasks', 'cancel_task', '项目负责人或管理员取消未交付任务，包括执行中任务。先查 get_task_workflow，提供最新快照与原因；可能仍在运行时，在操作者确认中止后传 confirm_active。', taskCancel,
      async ({ task_code, ...args }, actor) => {
        await assertProjectObject(actor.projectCode, 'task', task_code);
        return withTaskLink(actor.projectCode, await execution.apply(task_code, actor.principalCode, { action: 'cancel_execution', ...args }, taskWriteOrigin(actor)));
      }, { idempotentHint: false, destructiveHint: true }),
    projectCapability('tasks', 'assign_task_review', '项目负责人或管理员指派验收人，改派验收须说明原因。先查 get_task_workflow，传最新快照和成果作者以外的成员编码。结束进行中的验收需操作者明确同意后传 confirm_active。', taskReviewAssign,
      ({ task_code, ...args }, actor) => writeDelivery(actor, task_code, { action: 'assign_review', ...args }),
      { idempotentHint: false, destructiveHint: true }),
    projectCapability('tasks', 'start_task_review', '非成果作者开始独立验收。先确认 get_task_workflow 的交付与验收人，提供最新任务快照。', taskReviewStart,
      ({ task_code, ...args }, actor) => writeDelivery(actor, task_code, { action: 'start_review', ...args }), { idempotentHint: false }),
    projectCapability('tasks', 'finish_task_review', '当前验收人传交付编码、最新快照、验收项和实际结论。验收中可通过、退回或要求补证，通过须覆盖全部验收项。待补证时若 delivery.can_return_review 为真，只能用 result=return 退回修改。', taskReviewFinish,
      ({ task_code, ...args }, actor) => writeDelivery(actor, task_code, { action: 'finish_review', ...args }), { idempotentHint: false }),
    projectCapability('tasks', 'close_task', '项目负责人或管理员关闭已独立验收通过的任务。使用最新快照。', taskAction,
      async ({ task_code, base_snapshot }, actor) => {
        await assertProjectObject(actor.projectCode, 'task', task_code);
        return withTaskLink(actor.projectCode, dataOf<{ task_code: string; status: 'closed'; base_snapshot: number }>(await verification.closeTask({
          taskCode: task_code, principalCode: actor.principalCode, baseSnapshot: base_snapshot,
        }, taskWriteOrigin(actor))));
      }, { idempotentHint: false }),
    projectCapability('testing', 'record_test_execution', '登记项目已有用例的实际测试结果、执行环境、版本和证据链接，关联到对应任务。用于登记已验证事实，任务状态由执行流程更新。', testRun,
      async (args, actor) => {
        await assertProjectObject(actor.projectCode, 'task', args.task_code);
        const result = await testing.createExecution({ ...actor, input: { ...args, source: 'agent' } }, taskWriteOrigin(actor));
        if (!result.ok) return dataOf(result);
        const { code, counts, task_code } = result.data;
        return { code, counts, task_code, projectCode: actor.projectCode, url: webUrl(actor.projectCode, '/testing?tab=executions&item=' + code) };
      }, { idempotentHint: false }),
  ] : [];
  const personalExperience = grant.allowPersonalExperienceWrite === true && grant.allowPersonalMemory;
  const projectExperience = grant.allowProjectExperienceWrite === true;
  const writeInputs = personalExperience ? projectExperience ? bothInputs : personalInputs : projectInputs;
  const mayWriteExperience = (args: { scope: 'personal' | 'project' }, role: string) =>
    args.scope === 'personal' ? personalExperience : projectExperience && role !== 'viewer';
  function writeExperience(actor: ProjectActor, scope: 'personal' | 'project', operation: 'propose' | 'outcome',
    turn: z.output<typeof MemoryReadTurnOptions> | undefined, execute: (tx: Db) => Promise<ExperienceView>) {
    if (!checkExperienceWrite) throw new DomainError('connector_experience_write_forbidden', '经验写入需要有效的连接授权。');
    return db.transaction(async tx => {
      await checkExperienceWrite(tx, actor, scope);
      return runExperienceWrite(tx as unknown as Db, actor, `mcp:${grant.connectionCode}`, grant.allowPersonalMemory, turn, operation, scope, execute);
    });
  }
  const experienceWrites = captureEnabled && (personalExperience || projectExperience) ? [
    turnCapability('memory', 'propose_experience', '记录有原始证据和适用条件的候选经验。重试用原 eventId，纳入读取轮次时传 goal 和最新 receipt。',
      writeInputs.propose,
      (args, actor, turn) => writeExperience(actor, args.scope, 'propose', turn,
        tx => createMemoryExperienceUseCases(tx).propose({ ...args, ...actor })),
      { idempotentHint: true }, mayWriteExperience),
    turnCapability('memory', 'record_experience_outcome', '附原始证据和所见修订号记录支持或反证。纳入读取轮次时传 goal 和最新 receipt。',
      writeInputs.outcome,
      (args, actor, turn) => writeExperience(actor, args.scope, 'outcome', turn,
        tx => createMemoryExperienceUseCases(tx).record({ ...args, ...actor })),
      { idempotentHint: true }, mayWriteExperience),
  ] : [];
  const search = capability('projects', 'search_tools',
    '空参数看模块简介。按 module、中英文 query 和 access 查找工具，传 projectCode 按当前角色筛选。用返回的 nextOffset 翻页，查单个输入定义可传完整工具名和 includeSchema=true。',
    SearchRemoteMcpToolsInput, async (input): Promise<ReturnType<typeof searchRemoteMcpTools>> =>
      searchRemoteMcpTools(await visibleTools(input.projectCode), input));
  const tools = grant.backgroundExecutor ? read.filter(tool =>
    ['get_connection_context', 'poll_agent_inbox', 'reply_agent_task'].includes(tool.name)) :
    [search, ...read, ...write, ...experienceWrites, ...workspace.map(({ tool }) => tool)];
  async function visibleTools(projectCode?: string) {
    const target = projectCode ?? grant.projectCode;
    if (!target) return tools;
    const { role } = await projectAccess(target, await currentPrincipal());
    const allowedWrites = role === 'viewer' ? [] : write.filter(tool => !managerTaskTools.has(tool.name) || isProjectManager(role));
    const allowedExperiences = role === 'viewer' && !personalExperience ? [] : experienceWrites;
    const actions = workspace.filter(({ action }) => action.scope === 'account' || agentWorkspaceRoleAllows(action, role));
    return [search, ...read, ...allowedWrites, ...allowedExperiences, ...actions.map(({ tool }) => tool)];
  }
  return tools;
}
