import type { Command } from 'commander';
import { DomainError } from '@team-synergy/domain';
import {
  agentWorkspaceActionByName, agentWorkspaceActions, agentWorkspaceInputSchema,
  PublicCodeSchema, SearchLocalAgentToolsInput, searchAgentTools,
} from '@team-synergy/contracts';
import { z } from 'zod';
import { AgentToolInputError, type AgentToolOptions } from './agent-capabilities.js';
import { experienceWriteFlags, experienceWriteScopes } from './agent-experience-options.js';
import { createAgentConnection } from './agent-connection.js';
import { registerPersonaCommands } from './agent-persona-tools.js';
import { optionalAgent, selectedAgent } from './agent-persona.js';
import { deviceLoginExample, deviceLoginStep } from './browser-auth.js';
import { createAgentToolSession, localAgentCatalog, selectedWorkspaceSession, selectedWorkspaceTools, serveMemoryMcp } from './memory-mcp.js';
import { hostAgent } from './agent-instance.js';

type Print = (result: { ok: true; data: unknown }) => void;
const projectHelp = '请执行 tsp project list 核对 project_code，再用 --project CODE 指定项目，或在 --input 中提供 projectCode。';
const firstReadHelp = [
  '首次使用 · 只读查看交付进度和我的待办',
  '  1. ' + deviceLoginStep,
  '     ' + deviceLoginExample,
  '  2. tsp tools call get_connection_context     核对本机 Agent 使用的账号',
  '  3. tsp project list                         按团队和项目名确认 project_code',
  '  4. tsp tools call get_project_delivery_brief --project CODE',
  '     把 CODE 换成上一步的 project_code。项目不可见时先核对账号与项目成员权限。',
  '  项目资料、记忆和代码可用本机 tsp mcp（stdio）。查询交付简报用 CLI 或 HTTP Connector。',
].join('\n');

type CliToolOptions = AgentToolOptions & { harness?: string; hostHome?: string };

function hostFlags(command: Command) {
  return command.option('--harness <name>', '沿用该客户端的专属分身、固定项目和已启用的工具')
    .option('--host-home <directory>', '指定宿主配置目录的绝对路径');
}
function cliTools(options: CliToolOptions = {}) {
  if (options.hostHome && !options.harness) throw new DomainError('agent_options_conflict', '--host-home 需要指定 --harness。');
  if (options.harness) {
    if (options.personalManagement || experienceWriteScopes(options).length)
      throw new DomainError('agent_options_conflict', '不能覆盖该客户端的固定权限。');
    const selected = hostAgent({ harness: options.harness, hostHome: options.hostHome });
    const { baseOptions, catalog } = selectedWorkspaceTools(selected, options);
    return [...localAgentCatalog(baseOptions), ...catalog];
  }
  const selected = optionalAgent();
  const sessions = selected?.choice.project_code
    ? selectedWorkspaceTools(selected, options).catalog.filter(tool => tool.name === 'agent_collaboration') : [];
  return [
    ...localAgentCatalog(options),
    ...sessions,
    ...agentWorkspaceActions.map(action => ({
      name: action.name, module: action.module, description: action.description,
      get inputSchema() { return z.toJSONSchema(agentWorkspaceInputSchema(action), { io: 'input' }); },
      annotations: { readOnlyHint: action.method === 'GET', destructiveHint: action.destructive ?? false },
    })),
  ];
}
function searchCliTools(args: unknown, options: CliToolOptions) {
  const input = SearchLocalAgentToolsInput.safeParse(args);
  if (!input.success) throw new DomainError('agent_invalid_input', input.error.issues.map(issue =>
    `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; '));
  return searchAgentTools(cliTools(options), input.data);
}
function inputJson(text: string): unknown {
  if (Buffer.byteLength(text, 'utf8') > 64000) throw new DomainError('agent_input_too_large', '工具输入超过64KB');
  try { return JSON.parse(text); } catch { throw new DomainError('agent_invalid_input', '请输入有效JSON'); }
}
async function call(name: string, input: unknown, print: Print, options: AgentToolOptions = {}, projectCode?: string) {
  if (projectCode !== undefined) {
    if (!PublicCodeSchema.safeParse(projectCode).success) throw new DomainError('agent_invalid_input', projectHelp);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new DomainError('agent_invalid_input', '--input 需要 JSON 对象。');
    if ('projectCode' in input && input.projectCode !== projectCode)
      throw new DomainError('agent_invalid_input', '--project 与输入的 projectCode 不一致');
    input = { ...input, projectCode };
  }
  if (name === 'search_tools') return print({ ok: true, data: searchCliTools(input, options) });
  const workspaceAction = agentWorkspaceActionByName(name);
  if (workspaceAction) {
    const parsed = agentWorkspaceInputSchema(workspaceAction).safeParse(input);
    if (!parsed.success) throw new DomainError('agent_invalid_input', parsed.error.issues.map(issue =>
      issue.path[0] === 'projectCode' ? projectHelp : `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; '));
    print({ ok: true, data: await createAgentConnection().runWorkspaceAction(name, parsed.data) });
    return;
  }
  try { print({ ok: true, data: await createAgentToolSession(options).call(name, input) }); }
  catch (error) {
    if (error instanceof AgentToolInputError) throw new DomainError('agent_invalid_input', error.message);
    throw error;
  }
}
export function registerAgentToolCommands(program: Command, print: Print) {
  program.description(program.description() + '\n\n' + firstReadHelp);
  const agent = program.command('agent').description('选择工作区 Agent、接入宿主、记录和恢复工作');
  registerPersonaCommands(agent, print);
  const service = program.command('service').description('管理此登录目录的 tspd 后台协作服务');
  service.command('autostart <action>').description('登录系统时启动后台协作，默认关闭。使用 enable、disable 或 status')
    .action(async action => {
      const { serviceLogin } = await import('./collab-service.js');
      print({ ok: true, data: await serviceLogin(action) });
    });
  agent.command('release').description('断开该项目全部执行器后，明确允许原客户端恢复自动应答')
    .requiredOption('--agent-code <code>', '分身编码').requiredOption('--project <code>', '项目编码')
    .action(async options => {
      const { releaseBackground } = await import('./collab-bindings.js');
      print({ ok: true, data: await releaseBackground(options.agentCode, options.project) });
    });
  for (const action of ['start', 'stop', 'restart', 'status', 'doctor'] as const) {
    service.command(action).description({ start: '启动或复用服务', stop: '停止服务，保留绑定', restart: '重新启动服务',
      status: '查看后台执行器状态', doctor: '检查设备绑定和执行器，不领取消息' }[action]).action(async () => {
      const { controlService } = await import('./collab-service.js');
      print({ ok: true, data: await controlService(action) });
    });
  }
  const clients = 'codex / dsh / opencode / claudecode / antigravity';
  for (const command of ['doctor', 'disconnect']) {
    agent.command(command).description(command === 'doctor' ? '核对分身、宿主配置、心跳和应答状态' : '断开指定客户端，保留设备登录和其他连接')
      .requiredOption('--harness <name>', clients)
      .option('--host-home <directory>', '指定宿主配置目录的绝对路径')
      .option('--background', '仅管理后台协作，保留原生 MCP 配置')
      .option('--agent-code <code>', '选择后台分身')
      .option('--project <code>', '选择后台项目')
      .action(async opts => {
        const { manageInstance } = await import('./agent-connect.js');
        print({ ok: true, data: await manageInstance(opts, command === 'disconnect') });
      });
  }
  experienceWriteFlags(agent.command('connect')).requiredOption('--harness <name>', clients)
    .option('--agent <handle>', '绑定当前设备下该客户端的专属分身，例如 @mia')
    .option('--agent-code <code>', '核对网页所选分身，避免接入其他账号的同名分身')
    .option('--api <url>', '平台 API 地址，未登录时打开浏览器授权')
    .option('--web <url>', '浏览器授权页面的站点地址')
    .option('--no-browser', '首次接入时仅打印设备授权地址，不自动打开浏览器')
    .option('--wake', '开启 Codex 或 DSH Web 只读咨询自动应答')
    .option('--background', '由 tspd 后台应答，默认固定执行器，不安装原生 MCP 或插件。Antigravity 使用官方 agy acp')
    .option('--role <role>', '后台执行器角色 fixed / preferred / backup')
    .option('--daily-limit <count>', '后台每天每个绑定的模型尝试次数，默认 50', Number)
    .option('--private-chat', '允许该客户端协作工具处理本人分身私聊')
    .option('--switch', '确认切换该客户端的分身或接入选项')
    .requiredOption('--project <code>', '固定项目编号').option('--capture', '显式注册已验证的原生会话采集')
    .option('--read-only', '仅开放查询工具，与 --capture 互斥')
    .option('--require-memory-turn', '为该连接安装严格记忆轮次协议')
    .option('--host-home <directory>', '宿主配置目录绝对路径。Antigravity 仅本地 MCP 可指定，默认 ~/.gemini/config。Claude Code 仅限后台协作')
    .option('--runtime <file>', '宿主可执行文件绝对路径')
    .action(async opts => {
      const { connectAgent } = await import('./agent-connect.js');
      print({ ok: true, data: await connectAgent(opts) });
    });

  const tools = program.command('tools').description('与 HTTP Connector 共用的平台动作目录及本机工具入口')
    .addHelpText('after', '\n' + firstReadHelp + '\n\n查找只读工具或核对参数\n  tsp tools search 待办 --access read\n  tsp tools search get_project_delivery_brief --schema');
  hostFlags(experienceWriteFlags(tools.command('list'))).description('列出本机 CLI 可识别的工具及完整参数定义')
    .option('--allow-personal-management', '额外列出本人记忆编辑/撤回工具').action(opts =>
    print({ ok: true, data: cliTools({ ...opts, personalManagement: !!opts.allowPersonalManagement }).map(({ module: _module, ...tool }) => tool) }));
  hostFlags(experienceWriteFlags(tools.command('search [query]'))).description('检索当前 CLI 工具目录，实际调用时验证账号及项目权限')
    .option('--module <name>', '模块名称').option('--limit <count>', '每页最多 20 个结果', Number)
    .option('--offset <count>', '从上页 nextOffset 继续', Number)
    .option('--access <mode>', 'read 只读工具，write 可能改变状态的工具')
    .option('--schema', '按完整工具名称查询时附上输入定义')
    .option('--allow-personal-management', '额外检索本人记忆编辑/撤回工具')
    .action((query, opts) => {
      const { module, access, limit, offset, schema: includeSchema } = opts;
      print({ ok: true, data: searchCliTools({ query, module, access, limit, offset, includeSchema },
        { ...opts, personalManagement: !!opts.allowPersonalManagement }) });
    });
  hostFlags(experienceWriteFlags(tools.command('call <name>'))).description('调用单个工具，项目操作按当前账号权限执行')
    .addHelpText('after', '\n' + firstReadHelp + '\n\n查看当前分身参与的项目协作会话，可省略 --harness 沿用已选工作区分身\n' +
      '  tsp tools call agent_collaboration --harness codex --input \'{"command":{"action":"list"}}\'')
    .option('--input <json>', '参数对象，用 tsp tools search 工具名 --schema 核对字段', '{}')
    .option('--project <code>', '本次调用的项目编号，不要求本机工作区绑定')
    .option('--allow-personal-management', '显式开放本次本人记忆管理调用')
    .action(async (name, opts) => {
      const input = inputJson(opts.input);
      if (opts.hostHome && !opts.harness) throw new DomainError('agent_options_conflict', '--host-home 需要指定 --harness。');
      if (!opts.harness && name !== 'agent_collaboration')
        return call(name, input, print, { ...opts, personalManagement: !!opts.allowPersonalManagement }, opts.project);
      const selected = opts.harness ? hostAgent(opts) : selectedAgent();
      if (!selected.choice.project_code)
        throw new DomainError('agent_project_unbound', '请用 tsp agent use HANDLE --project CODE 选择共享项目中的分身。');
      if (opts.project && opts.project !== selected.choice.project_code || opts.allowPersonalManagement || experienceWriteScopes(opts).length)
        throw new DomainError('agent_options_conflict', '本次调用不能覆盖该客户端的固定项目和权限。');
      const session = selectedWorkspaceSession(selected, {});
      try { print({ ok: true, data: await session.call(name, input) }); }
      catch (error) {
        if (error instanceof AgentToolInputError) throw new DomainError('agent_invalid_input', error.message);
        throw error;
      } finally { await session.close(); }
    });
  experienceWriteFlags(program.command('mcp')).description('启动项目记忆、资料和代码检索 MCP stdio 服务')
    .addHelpText('after', [
      '\n默认由 Agent 宿主启动。普通连接先调用 get_connection_context，确认项目后调用 list_project_materials。',
      '项目交付简报可通过 HTTP Connector 或 tsp tools call get_project_delivery_brief --project CODE 查看。',
      '在当前工作区用 tsp agent use HANDLE 选择人格，重启普通连接即可同时使用本机工具、工作记录和协作能力。',
      '使用 --agent 时仅提供分身协作工具。先用 tsp project list 确认项目，将分身共享到该项目，再以 --project CODE 启动或向 list_project_agents 传入 projectCode。',
      '加上 --read-only 时仅列出项目分身。核对关联任务可在已登录的 CLI 运行 tsp task status <task_code>。',
    ].join('\n'))
    .option('--agent <handle>', '使用设备派生短期分身会话，提供协作工具')
    .option('--instance <id>', '从设备档案读取已接入客户端的固定分身和授权范围')
    .option('--project <code>', '默认项目编号；可由各工具的 projectCode 覆盖，不要求本机绑定')
    .option('--allow-personal-management', '额外开放本人记忆编辑/撤回；不扩大平台权限')
    .option('--read-only', '只开放读取工具')
    .option('--require-memory-turn', '记忆取证需要传顶层轮次参数')
    .option('--memory-task-id <id>', '当前 MCP 进程仅服务一道题，由宿主续接回执')
    .option('--memory-task-needs <kinds>', '单题要求的证据类型，以逗号分隔：project_original、personal_preference')
    .option('--lock-project', '固定 --project，拒绝其他项目参数')
    .action(async opts => {
      try {
        if (opts.readOnly && (opts.allowPersonalManagement || experienceWriteScopes(opts).length > 0)) {
          throw new DomainError('agent_options_conflict', '只读模式不能开放个人记忆管理或经验写入');
        }
        if (opts.lockProject && !PublicCodeSchema.safeParse(opts.project).success) {
          throw new DomainError('invalid_project_code', '固定项目需要有效的 --project 公开编码');
        }
        await serveMemoryMcp({ ...opts, personalManagement: !!opts.allowPersonalManagement, projectCode: opts.project,
          readOnly: !!opts.readOnly, lockProject: !!opts.lockProject });
      }
      catch (error) {
        process.stderr.write((error instanceof DomainError ? error.code + ': ' + error.message : 'agent_mcp_failed') + '\n');
        process.exitCode = 1;
      }
    });
}

/** Human-friendly aliases still execute the same schemas and handlers as MCP. */
export function registerProjectMaterialCommands(docs: Command, print: Print) {
  docs.command('index').description('列出项目文档目录、引用与版本；测试资料仅收录 guide/environment，执行证据从 task/test 查询')
    .option('--project <code>', '明确项目编号，不要求本机绑定')
    .option('--query <text>').option('--offset <count>', '目录偏移', Number).option('--limit <count>', '最多100', Number)
    .action(opts => { const { project, ...input } = opts; return call('list_project_materials', input, print, {}, project); });
  docs.command('glob <pattern>').description('按 sourceKind/objectCode.md 的虚拟路径筛选目录')
    .option('--project <code>', '明确项目编号，不要求本机绑定')
    .option('--offset <count>', '目录偏移', Number).option('--limit <count>', '最多100', Number)
    .action((pattern, opts) => { const { project, ...input } = opts; return call('glob_project_materials', { ...input, pattern }, print, {}, project); });
  docs.command('grep <pattern>').description('查当前项目资料的字面/正则文本，包含来源和行号')
    .option('--project <code>', '明确项目编号，不要求本机绑定')
    .option('--path-glob <pattern>').option('--mode <mode>', 'literal或regex')
    .option('--case-sensitive').option('--context-lines <count>', '上下文行数0..5', Number)
    .option('--offset <count>', '匹配偏移', Number).option('--limit <count>', '最多100', Number)
    .option('--max-chars <count>', '最多32000字符', Number)
    .action((pattern, opts) => { const { project, ...input } = opts; return call('grep_project_materials', { ...input, pattern }, print, {}, project); });
  docs.command('read <path>').description('实时读取目录虚拟路径的当前或明确历史修订')
    .option('--project <code>', '明确项目编号，不要求本机绑定')
    .option('--revision <number>', '明确指定历史修订', Number).option('--offset <count>', '字符偏移', Number)
    .option('--limit <count>', '最多16000字符', Number).option('--start-line <count>', '起始行', Number)
    .option('--end-line <count>', '结束行', Number)
    .action((path, opts) => { const { project, ...input } = opts; return call('read_project_material', { ...input, path }, print, { requireMemoryTurn: false }, project); });
  docs.command('graph').description('查询项目资料与共享记忆的 Wiki 关联知识图谱（1~2 跳正反向关联）')
    .option('--project <code>', '明确项目编号，不要求本机绑定')
    .option('--path <virtualPath>', '资料虚拟路径，例如 requirement/<20位编码>.md')
    .option('--source <citation>', '20 位资料修订或记忆来源编码')
    .option('--node <nodeKey>', '图谱节点键，例如 material:architecture:<编码>')
    .option('--query <text>', '关键词定位锚点节点')
    .option('--hops <count>', '遍历跳数 1 或 2', Number)
    .option('--direction <dir>', 'out / in / both')
    .option('--include-hierarchy', '包含目录/模块树骨架归属边')
    .option('--limit <count>', '最多 60 个邻居节点', Number)
    .action(opts => {
      const { project, source, node, includeHierarchy, ...rest } = opts;
      const input = {
        ...rest,
        ...(source ? { sourceCitation: source } : {}),
        ...(node ? { nodeKey: node } : {}),
        ...(includeHierarchy ? { includeHierarchy: true } : {}),
      };
      return call('query_project_wiki_graph', input, print, { requireMemoryTurn: false }, project);
    });
}
