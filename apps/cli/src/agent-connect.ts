import { existsSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PublicCodeSchema } from '@team-synergy/contracts';
import { withDeviceProfileLock } from '@team-synergy/contracts/device-session';
import { DomainError } from '@team-synergy/domain';
import { createAgentConnection } from './agent-connection.js';
import { connectBackground, disconnectBackground, selectBackground, validateBackground, type BackgroundOptions } from './collab-bindings.js';
import { readConfig, hostsRun } from './agent-host-config.js';
import { hostLocation, hostAgent, instanceReport, type HostSelection } from './agent-instance.js';
import { prepareInstance } from './agent-persona.js';
import { planDshWeb } from './agent-dsh-config.js';
import { experienceWriteScopes, type ExperienceWriteOptions } from './agent-experience-options.js';
import { authDirectory } from './auth-store.js';
import { ensureDeviceLogin } from './browser-auth.js';
import { previousCliLauncher } from './cli-update.js';
import { doctorHarness, harnessRuntimePath, harnessRuntimeVersion, installHarness, readHarnessConfig, sameHarnessWorkspace, writeHarnessConfig,
} from './memory-harness-install.js';
import { memoryContext } from './memory.js';

type Options = ExperienceWriteOptions & BackgroundOptions & { project: string; capture?: boolean; readOnly?: boolean;
  requireMemoryTurn?: boolean; wake?: boolean;
  api?: string; web?: string; browser?: boolean };
export type Stdio = { command: string; args: string[]; env: Record<string, string> };
export type ManagedHostPlan = { wake: boolean; replace?: boolean; disconnect?: boolean; project?: Stdio; previous?: Stdio };
type ConfigRecord = Record<string, unknown>;
export type Change = { matches: boolean; apply: () => void; remove?: () => void; rollback?: () => void };
const name = 'team_synergy_local';
const object = (value: unknown): value is ConfigRecord => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function jsonObject(raw: string): ConfigRecord {
  if (!raw.trim()) return {};
  try {
    const data: unknown = JSON.parse(raw);
    if (object(data)) return data;
  } catch { /* Do not overwrite invalid input. */ }
  throw new DomainError('agent_config_invalid', '连接配置格式无效，已保留原内容');
}

function conflict(): never {
  throw new DomainError('agent_mcp_conflict', '已存在不同配置的 team_synergy_local，未覆盖现有连接');
}

function fromEntry(entry: unknown, expected: Stdio): boolean {
  return object(entry) && (entry.type === undefined || entry.type === 'stdio') && entry.url === undefined && entry.command === expected.command &&
    isDeepStrictEqual(entry.args, expected.args) && isDeepStrictEqual(entry.env, expected.env);
}

function previousSources(managed?: ManagedHostPlan) {
  const { project, previous } = managed ?? {};
  const previousProject = previous && project && { ...previous, args: previous.args.slice(0, 1).concat(project.args.slice(1)) };
  return [previous, project, previousProject];
}

function planCodex(source: Stdio, root: string, home: string, runtime: string, managed?: ManagedHostPlan): Change {
  const env = { ...process.env, CODEX_HOME: home };
  const list = (): unknown => {
    const servers: unknown = JSON.parse(hostsRun(runtime, ['mcp', 'list', '--json'], root, env));
    if (!Array.isArray(servers)) throw new DomainError('agent_config_invalid', 'Codex 未返回可验证的 MCP 配置清单');
    if (!servers.some(server => object(server) && server.name === name)) return undefined;
    return JSON.parse(hostsRun(runtime, ['mcp', 'get', name, '--json'], root, env)) as unknown;
  };
  const prior = list();
  const expected = (entry: unknown, spec = source) => object(entry) && entry.name === name && entry.enabled === true && fromEntry(entry.transport, spec) &&
    object(entry.transport) && (entry.transport.cwd === undefined || entry.transport.cwd === null) &&
    (entry.transport.env_vars === undefined || isDeepStrictEqual(entry.transport.env_vars, [])) &&
    Object.keys(entry.transport).every(key => ['type', 'command', 'args', 'env', 'env_vars', 'cwd'].includes(key)) &&
    Object.entries(entry).every(([key, value]) => ['name', 'enabled', 'transport'].includes(key) || value === null);
  const add = (spec: Stdio) => {
    hostsRun(runtime, ['mcp', 'add', name, '--env', 'TSP_HOME=' + spec.env.TSP_HOME,
      '--', spec.command, ...spec.args], root, env);
  };
  const previous = managed?.previous;
  const matches = expected(prior) || Boolean(managed?.disconnect && previous && expected(prior, previous));
  // Match exact managed or project-only commands, including the previous
  // installed launcher. Wrappers and custom tool settings remain untouched.
  const migrate = matches ? undefined : previousSources(managed).find(spec => spec && expected(prior, spec));
  if (migrate && !managed?.replace) throw new DomainError('agent_mcp_conflict',
    '已存在标准 Codex 连接。确认要用当前版本接入此分身时，请在完整接入命令后加 --switch。');
  if (prior !== undefined && !matches && !migrate) conflict();
  let attempted = false;
  return { matches, remove() {
    if (!matches || !isDeepStrictEqual(prior, list())) conflict();
    hostsRun(runtime, ['mcp', 'remove', name], root, env);
    if (list() !== undefined) conflict();
  }, apply() {
    if (!isDeepStrictEqual(prior, list())) conflict();
    if (matches) return;
    attempted = true;
    add(source);
    if (!expected(list())) throw new DomainError('agent_config_unverified', 'Codex 未读回本次配置，请核对宿主清单');
  }, rollback() {
    if (!attempted || !expected(list())) return;
    if (migrate) add(migrate);
    else hostsRun(runtime, ['mcp', 'remove', name], root, env);
    if (!isDeepStrictEqual(prior, list())) throw new DomainError('agent_config_unverified', '无法核实回退结果，请检查 Codex 中的连接。');
  } };
}

function planDsh(source: Stdio, home: string, runtime: string): Change {
  harnessRuntimeVersion('dsh', runtime);
  const file = path.join(home, 'cordis.patch.yml'), before = readConfig(file);
  const patch = readHarnessConfig(before, 'dsh', runtime);
  if (!Array.isArray(patch)) throw new DomainError('agent_config_invalid', 'DSH patch 不是受支持的数组');
  const desired = { id: 'tsp-agent-local', name: '@deepseek-ai/dsh-mcp-client', config: {
    serverName: name, transport: 'stdio', ...source, failOnStartupError: false, toolCallTimeoutMs: 60000,
  } };
  const entries = patch.flatMap(item => object(item) && Array.isArray(item.insert) ? item.insert : []);
  const found = entries.filter(entry => object(entry) && (entry.id === desired.id || object(entry.config) && entry.config.serverName === name));
  if (found.length > 1 || found.length === 1 && !isDeepStrictEqual(found[0], desired)) conflict();
  return { matches: found.length === 1, apply() { writeHarnessConfig(file, JSON.stringify([...patch, { insert: [desired] }], null, 2) + '\n', before); } };
}

function planOpenCode(source: Stdio, root: string, home: string): Change {
  const explicit = process.env.OPENCODE_CONFIG;
  if (explicit || process.env.OPENCODE_CONFIG_CONTENT || process.env.OPENCODE_CONFIG_DIR || existsSync(path.join(home, 'opencode.jsonc'))) {
    throw new DomainError('agent_config_invalid', '检测到 OpenCode 自定义配置或 JSONC，请保留现有设置并按接入页高级示例配置');
  }
  const projectOverride = path.join(root, 'opencode.json');
  if (path.resolve(home) !== path.resolve(root) &&
      [readConfig(projectOverride), readConfig(path.join(root, 'opencode.jsonc'))].some(raw => raw.includes('"' + name + '"'))) {
    conflict();
  }
  const file = path.join(home, 'opencode.json'), before = readConfig(file), config = jsonObject(before);
  if (config.mcp !== undefined && !object(config.mcp)) throw new DomainError('agent_config_invalid', 'OpenCode 的 MCP 配置必须为对象');
  const mcp = (config.mcp ?? {}) as ConfigRecord;
  const desired = { type: 'local', command: [source.command, ...source.args], environment: source.env, enabled: true };
  if (mcp[name] !== undefined && !isDeepStrictEqual(mcp[name], desired)) conflict();
  return { matches: mcp[name] !== undefined, remove() {
    const copy = { ...mcp };
    delete copy[name];
    writeHarnessConfig(file, JSON.stringify({ ...config, mcp: copy }, null, 2) + '\n', before);
  }, apply() {
    writeHarnessConfig(file, JSON.stringify({ ...config, mcp: { ...mcp, [name]: desired } }, null, 2) + '\n', before);
  } };
}

function planAntigravity(source: Stdio, root: string, home: string, managed?: ManagedHostPlan): Change {
  const servers = (config: ConfigRecord): ConfigRecord => {
    if (config.mcpServers === undefined) return {};
    if (!object(config.mcpServers)) throw new DomainError('agent_config_invalid', 'Antigravity 的 mcpServers 必须为对象。');
    return config.mcpServers;
  };
  // CLI and IDE read both the global config and a workspace override. Never silently shadow a user entry.
  const workspace = path.join(root, '.agents');
  if (!managed?.disconnect && !sameHarnessWorkspace(workspace, home) &&
      servers(jsonObject(readConfig(path.join(workspace, 'mcp_config.json'))))[name] !== undefined) conflict();
  const file = path.join(home, 'mcp_config.json'), existed = existsSync(file);
  const before = readConfig(file), config = jsonObject(before), mcp = servers(config);
  const prior = mcp[name];
  const matches = isDeepStrictEqual(prior, source) || Boolean(managed?.disconnect && managed.previous && isDeepStrictEqual(prior, managed.previous));
  if (prior !== undefined && !matches) {
    if (!previousSources(managed).some(spec => spec && isDeepStrictEqual(prior, spec))) conflict();
    if (!managed?.replace) throw new DomainError('agent_mcp_conflict',
      '已识别 Antigravity 原有连接。确认切换时，请在完整接入命令后加 --switch。');
  }
  const encode = (mcpServers: ConfigRecord) => JSON.stringify({ ...config, mcpServers }, null, 2) + '\n';
  const updated = encode({ ...mcp, [name]: source });
  return { matches, apply() { writeHarnessConfig(file, updated, before); }, remove() {
    if (!matches) conflict();
    const copy = { ...mcp };
    delete copy[name];
    writeHarnessConfig(file, encode(copy), before);
  }, rollback() {
    if (readConfig(file) !== updated) return;
    if (existed) writeHarnessConfig(file, before, updated);
    else unlinkSync(file);
  } };
}

function planClaude(source: Stdio, root: string, runtime: string): Change {
  // Let Claude retain ownership of its own account state and project path normalization.
  // Local-scope configuration is documented in ~/.claude.json; alternate config dirs are ambiguous.
  if (process.env.CLAUDE_CONFIG_DIR) throw new DomainError('agent_config_invalid', 'Claude Code 使用自定义目录，请按高级示例配置');
  const file = path.join(homedir(), '.claude.json');
  const current = (): unknown => {
    const config = jsonObject(readConfig(file));
    if (config.projects !== undefined && !object(config.projects)) throw new DomainError('agent_config_invalid', 'Claude Code 的项目配置无效');
    const projects = config.projects as ConfigRecord | undefined;
    const entries = Object.entries(projects ?? {}).filter(([location]) => sameHarnessWorkspace(location, root));
    if (entries.length > 1) conflict();
    const project = entries[0]?.[1];
    if (project === undefined) return undefined;
    if (!object(project) || (project.mcpServers !== undefined && !object(project.mcpServers))) {
      throw new DomainError('agent_config_invalid', 'Claude Code 的本地 MCP 配置无效');
    }
    return object(project.mcpServers) ? project.mcpServers[name] : undefined;
  };
  const prior = current();
  if (prior !== undefined && !fromEntry(prior, source)) conflict();
  return { matches: prior !== undefined, remove() {
    if (!fromEntry(current(), source)) conflict();
    hostsRun(runtime, ['mcp', 'remove', '--scope', 'local', name], root, process.env);
    if (current() !== undefined) conflict();
  }, apply() {
    const live = current();
    if (live !== undefined) { if (!fromEntry(live, source)) conflict(); return; }
    hostsRun(runtime, ['mcp', 'add', '--env', 'TSP_HOME=' + source.env.TSP_HOME,
      '--transport', 'stdio', '--scope', 'local', name, '--', source.command, ...source.args], root, process.env);
    if (!fromEntry(current(), source)) throw new DomainError('agent_config_unverified', 'Claude Code 未读回本次本地项目连接');
  } };
}

function managedSource(id: string): Stdio {
  return { command: process.execPath, args: [fileURLToPath(new URL('./index.js', import.meta.url)), 'mcp', '--instance', id],
    env: { TSP_HOME: path.resolve(authDirectory()) } };
}

function hostPlan(location: ReturnType<typeof hostLocation>, source: Stdio, runtime: string | undefined, managed?: ManagedHostPlan) {
  const { harness, home } = location;
  const workspace = realpathSync.native(process.cwd());
  if (harness === 'opencode') return planOpenCode(source, workspace, home);
  const prior = managed && previousCliLauncher();
  if (prior && managed) managed.previous = { ...source, command: prior.node, args: [prior.cli, ...source.args.slice(1)] };
  if (harness === 'antigravity') return planAntigravity(source, workspace, home, managed);
  if (!runtime) throw new Error('Missing harness runtime');
  if (harness === 'codex') return planCodex(source, workspace, home, runtime, managed);
  if (harness === 'dsh') return managed ? planDshWeb(source, home, runtime, managed) : planDsh(source, home, runtime);
  return planClaude(source, workspace, runtime);
}

export async function manageInstance(options: HostSelection, disconnect: boolean) {
  if (options.background) {
    const selected = selectBackground(options);
    if (disconnect) return disconnectBackground(selected);
    const { inspectBinding } = await import('./collab-service.js');
    return inspectBinding(selected);
  }
  if (options.agentCode !== undefined || options.project !== undefined) throw new DomainError('agent_options_conflict', '仅 --background 可以按项目和分身筛选。');
  const location = hostLocation(options);
  const selected = hostAgent(options);
  const { host } = selected;
  const plan = () => hostPlan(location, managedSource(location.id), host.runtime, { wake: host.wake, disconnect });
  if (disconnect) return withDeviceProfileLock(selected.scope.directory, () => {
    selected.check();
    let cleanupRequired = false;
    try {
      const change = plan();
      if (change.matches && change.remove) change.remove();
      else cleanupRequired = true;
    } catch { cleanupRequired = true; }
    // Losing access to a host, or a user edit, must not block local revocation.
    selected.check();
    unlinkSync(selected.scope.file);
    return { harness: host.harness, agentCode: selected.choice.agent_code, disconnected: true, restartRequired: true,
      cleanupRequired, ...(cleanupRequired && { nextStep: '本机分身绑定已断开，请在宿主中检查原有的 team_synergy_local 和协作插件设置。' }) };
  });
  const report = instanceReport(selected);
  try {
    if (!plan().matches) return { ...report, configured: false, configIssue: 'agent_config_missing',
      nextStep: '缺少托管配置，请用原接入命令修复。' };
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return { ...report, configured: false, configIssue: error.code, nextStep: error.message };
  }
  const current = await selected.runtime();
  return { ...report, configured: true, projectBound: current.project_bound,
    nextStep: !current.project_bound ? '请先确认项目共享范围。'
      : report.connectionIssue === 'identity' ? '上次启动未能核对分身，请确认登录账号和项目共享后重启宿主。'
      : report.connectionIssue === 'session' ? '上次启动未能建立分身会话，请检查设备登录和服务端版本后重启宿主。'
      : report.connectionIssue === 'scope' ? '服务端未确认此分身的项目和私聊权限，请核对服务端版本后重新接入。'
      : report.connectionIssue === 'tools' ? '上次启动未通过 list_project_agents 检查，请确认项目权限和网络后重启宿主。'
      : !report.online ? '请在宿主启用 MCP 并重启，检查插件兼容性。'
      : report.wake === 'disabled' ? '仅工具接入，未开启自动应答。'
      : report.wake === 'model_required' ? '请在 DSH Web 选择默认模型和服务商，等待下一次收件检查。'
      : report.wake === 'unsupported' ? '请核对服务端与宿主是否支持隔离应答。'
      : report.wake === 'unverified' || report.wake === 'stopped' ? '未检测到监听器，请确认已重启宿主并加载协作插件。'
      : report.wake === 'unavailable' ? host.harness === 'codex' ? '核对 Codex CLI 登录状态、网络和收件权限。' : '检查 DSH Web 默认模型和收件权限。'
      : report.wake === 'manual' ? '自动应答未完成，请从协作记录核对并手动处理。'
      : '请按协作记录中的任务回执核对应答。' };
}

export async function connectAgent(options: Options) {
  const location = hostLocation(options);
  const { harness, home } = location;
  const code = PublicCodeSchema.safeParse(options.project);
  if (!code.success) throw new DomainError('invalid_project_code', '项目编码必须为 20 位公开编码');
  if (harness === 'antigravity' && (options.background || options.wake)) {
    throw new DomainError('agent_executor_unsupported', 'Antigravity 暂不支持隔离自动应答。请移除 --background 和 --wake，使用本机 MCP 接入。');
  }
  validateBackground(options, !!(options.capture || options.readOnly || options.requireMemoryTurn || options.wake || experienceWriteScopes(options).length));
  if (!options.agent && (options.agent !== undefined || options.agentCode !== undefined || options.switch || options.privateChat || options.wake) ||
      options.readOnly && (options.privateChat || options.wake) ||
      options.wake && !['codex', 'dsh'].includes(harness)) {
    throw new DomainError('agent_options_conflict', '私聊或唤醒需要指定 --agent 且不可只读。--wake 仅用于 Codex 与 DSH Web 插件，独立后台协作用 --background。');
  }
  if (options.readOnly && options.capture) {
    throw new DomainError('agent_options_conflict', '仅查看模式不能同时注册采集');
  }
  const experienceScopes = experienceWriteScopes(options);
  if (options.readOnly && experienceScopes.length) throw new DomainError('agent_options_conflict', '仅查看模式不能开放经验写入');
  if ((harness === 'claudecode' || harness === 'antigravity') && options.capture) {
    const label = harness === 'claudecode' ? 'Claude Code' : 'Antigravity';
    throw new DomainError('agent_capture_unsupported', label + ' 当前支持 MCP，其原生采集尚未通过宿主验证');
  }
  const projectCode = code.data;
  if (options.api || options.web || options.agent) await ensureDeviceLogin(options.api, options.web, options.browser === false);
  const connection = createAgentConnection({ projectCode });
  const identity = await connection.getContext();
  if (!identity.connected) throw new DomainError('login_required', identity.nextStep);
  if (identity.projectCode !== projectCode) {
    throw new DomainError('project_forbidden', '当前 CLI 账号无法访问这个启用项目。请执行 tsp project list 核对项目编码和账号权限。');
  }
  if (options.background) return connectBackground(options, projectCode);
  const workspace = realpathSync.native(process.cwd());
  if (options.capture) {
    const bound = memoryContext();
    if (bound.projectCode !== projectCode || !sameHarnessWorkspace(workspace, bound.root)) {
      throw new DomainError('agent_capture_workspace_mismatch', '在已绑定此项目的工作区根目录运行；不会覆盖已有绑定');
    }
  }
  const memberHome = path.resolve(authDirectory());
  const source: Stdio = { command: process.execPath, args: [fileURLToPath(new URL('./index.js', import.meta.url)),
    'mcp', '--project', projectCode, '--lock-project', ...(options.readOnly ? ['--read-only'] : []),
    ...(options.requireMemoryTurn ? ['--require-memory-turn'] : []),
    ...experienceScopes.map(scope => `--allow-${scope}-experience-write`)], env: { TSP_HOME: memberHome } };
  const runtime = (harness !== 'opencode' && harness !== 'antigravity') || options.capture
    ? harnessRuntimePath(harness, options.runtime) : undefined;
  const instance = options.agent ? await prepareInstance(location.id, options.agent, projectCode, {
    harness, home, ...(runtime && { runtime }), readOnly: !!options.readOnly, wake: !!options.wake, privateChat: !!options.privateChat,
    requireMemoryTurn: !!options.requireMemoryTurn, allowPersonalExperienceWrite: !!options.allowPersonalExperienceWrite,
    allowProjectExperienceWrite: !!options.allowProjectExperienceWrite,
  }, !!options.switch, options.agentCode) : undefined;
  const plan = () => hostPlan(location, instance ? managedSource(location.id) : source, runtime,
    instance ? { project: source, wake: !!options.wake, replace: !!options.switch } : undefined);
  const initial = plan();
  let capture: 'not_requested' | 'configured' | 'unchanged' = 'not_requested';
  if (options.capture) {
    try {
      await installHarness({ harness, workspace, hostHome: home, runtime });
      capture = 'configured';
    } catch (error) {
      if (!(error instanceof DomainError) || error.code !== 'memory_harness_already_installed') throw error;
      const existing = await doctorHarness({ harness, workspace });
      if (existing.installed !== true || existing.capturePreflight?.allowed !== true) {
        throw new DomainError(existing.status, '现有会话采集配置需要检查，未覆盖');
      }
      capture = 'unchanged';
    }
  }
  let status: 'configured' | 'unchanged';
  try {
    // Native DSH capture merges into the same patch. Re-read before applying.
    const change = options.capture ? plan() : initial;
    if (instance) await withDeviceProfileLock(instance.directory, () => {
      instance.check();
      try {
        if (!change.matches) change.apply();
        if (!plan().matches) throw new DomainError('agent_config_unverified', '未读回刚注册的客户端连接');
        instance.save();
      } catch (error) {
        if (!change.matches) {
          if (change.rollback) change.rollback();
          else {
            const rollback = plan();
            if (rollback.matches) rollback.remove?.();
          }
        }
        throw error;
      }
    });
    else if (!change.matches) change.apply();
    status = change.matches && (!instance || instance.matches) ? 'unchanged' : 'configured';
  } catch (error) {
    if (capture !== 'configured') throw error;
    throw new DomainError('agent_connect_partial', '已注册会话采集，MCP 尚未配置。修正宿主配置后可重试。',
      { mcpError: error instanceof DomainError ? error.code : 'agent_config_failed', capture });
  }
  const restartRequired = status === 'configured' || capture === 'configured';
  return { harness, projectCode, workspace, serverName: name, status, access: options.readOnly ? 'read-only' : 'interactive', capture,
    restartRequired, ...(instance && { agentCode: instance.choice.agent_code, handle: instance.choice.handle,
      privateChat: !!options.privateChat, wake: options.wake ? 'pending_verification' : 'disabled',
      doctor: 'tsp agent doctor --harness ' + harness + (options.hostHome ? " --host-home '" + home.replace(/'/gu, "''") + "'" : '') }),
    nextStep: (restartRequired ? '请先重启 Agent 宿主。' : '') +
      '将 tryPrompt 发给 Agent。若找不到工具，请检查宿主是否已启用 ' + name + '。查看交付简报可用 HTTP Connector 或 tsp tools call get_project_delivery_brief --project ' + projectCode + '。',
    tryPrompt: '请用 ' + name + ' 的 get_connection_context 确认当前账号和项目，再用 list_project_materials 列出前 5 份资料及来源。只读查询，不修改项目。',
  };
}
