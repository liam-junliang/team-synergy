import type { Command } from 'commander';
import { DomainError } from '@team-synergy/domain';
import {
  agentWorkspaceActionByName, agentWorkspaceActions, agentWorkspaceInputSchema,
  PublicCodeSchema, SearchAgentToolsInput, searchAgentTools, type AgentToolModule,
} from '@team-synergy/contracts';
import { z } from 'zod';
import { AgentToolInputError, type AgentToolOptions } from './agent-capabilities.js';
import { experienceWriteFlags, experienceWriteScopes } from './agent-experience-options.js';
import { createAgentConnection } from './agent-connection.js';
import { createAgentToolSession, listAgentTools, serveMemoryMcp } from './memory-mcp.js';

type Print = (result: { ok: true; data: unknown }) => void;
function localToolModule(name: string): AgentToolModule {
  if (name.includes('memory') || name.includes('memories') || name.includes('experience')) return 'memory';
  if (name.includes('skill')) return 'skills';
  if (name.includes('material') || name.includes('wiki_graph')) return 'materials';
  if (name.includes('code_')) return 'code';
  return 'projects';
}

function cliTools(options: AgentToolOptions = {}) {
  return [
    ...listAgentTools(options).map(tool => ({ ...tool, module: localToolModule(tool.name) })),
    ...agentWorkspaceActions.map(action => ({
      name: action.name, module: action.module, description: action.description,
      inputSchema: z.toJSONSchema(agentWorkspaceInputSchema(action), { io: 'input' }),
      annotations: { readOnlyHint: action.method === 'GET', destructiveHint: action.destructive ?? false },
    })),
  ];
}
function inputJson(text: string): unknown {
  if (Buffer.byteLength(text, 'utf8') > 64000) throw new DomainError('agent_input_too_large', '工具输入超过64KB');
  try { return JSON.parse(text); } catch { throw new DomainError('agent_invalid_input', '请输入有效JSON'); }
}
async function call(name: string, input: unknown, print: Print, options: AgentToolOptions = {}, projectCode?: string) {
  if (projectCode !== undefined) {
    if (!PublicCodeSchema.safeParse(projectCode).success || !input || typeof input !== 'object' || Array.isArray(input))
      throw new DomainError('agent_invalid_input', '请提供有效项目编号和工具对象参数');
    if ('projectCode' in input && input.projectCode !== projectCode)
      throw new DomainError('agent_invalid_input', '--project 与输入的 projectCode 不一致');
    input = { ...input, projectCode };
  }
  const workspaceAction = agentWorkspaceActionByName(name);
  if (workspaceAction) {
    const parsed = agentWorkspaceInputSchema(workspaceAction).safeParse(input);
    if (!parsed.success) throw new DomainError('agent_invalid_input', parsed.error.issues.map(issue =>
      `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; '));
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
  const agent = program.command('agent').description('配置成员自带 Agent 的平台 MCP');
  experienceWriteFlags(agent.command('connect')).requiredOption('--harness <name>', 'codex / dsh / opencode / claudecode')
    .requiredOption('--project <code>', '固定项目编号').option('--capture', '显式注册已验证的原生会话采集')
    .option('--read-only', '仅开放查询工具，与 --capture 互斥')
    .option('--require-memory-turn', '为该连接安装严格记忆轮次协议')
    .option('--host-home <directory>', '已配置的 Codex/DSH/OpenCode 宿主目录')
    .option('--runtime <file>', '宿主可执行文件绝对路径')
    .action(async opts => {
      const { connectAgent } = await import('./agent-connect.js');
      print({ ok: true, data: await connectAgent(opts) });
    });

  const tools = program.command('tools').description('与 HTTP Connector 共用的平台动作目录及本机工具入口');
  experienceWriteFlags(tools.command('list')).option('--allow-personal-management', '额外列出本人记忆编辑/撤回工具').action(opts =>
    print({ ok: true, data: cliTools({ ...opts, personalManagement: !!opts.allowPersonalManagement }).map(({ module: _module, ...tool }) => tool) }));
  experienceWriteFlags(tools.command('search [query]')).description('按模块和中英文关键词检索工具')
    .option('--module <name>', '模块名称').option('--limit <count>', '最多 20 个结果', Number)
    .action((query, opts) => {
      const input = SearchAgentToolsInput.safeParse({ query, module: opts.module, limit: opts.limit });
      if (!input.success) throw new DomainError('agent_invalid_input', '请检查工具模块、关键词和结果数量');
      print({ ok: true, data: searchAgentTools(cliTools(opts), input.data) });
    });
  experienceWriteFlags(tools.command('call <name>')).option('--input <json>', '使用 tools list 中的同一输入schema', '{}')
    .option('--project <code>', '本次调用的项目编号，不要求本机工作区绑定')
    .option('--allow-personal-management', '显式开放本次本人记忆管理调用')
    .action((name, opts) => call(name, inputJson(opts.input), print, { ...opts, personalManagement: !!opts.allowPersonalManagement }, opts.project));
  experienceWriteFlags(program.command('mcp')).description('启动项目记忆、资料和代码检索 MCP stdio 服务')
    .option('--agent <handle>', '使用设备派生短期分身会话，提供协作工具')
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
