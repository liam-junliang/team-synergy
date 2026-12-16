import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { AgentExecutorRoleSchema, PublicCodeSchema } from '@team-synergy/contracts';
import { withDeviceProfileLock } from '@team-synergy/contracts/device-session';
import { DomainError } from '@team-synergy/domain';
import { z } from 'zod';
import { hostLocation, type HostSelection } from './agent-instance.js';
import { agentDigest, prepareInstance, selectedAgent, type AgentInstance, type SelectedAgent } from './agent-persona.js';
import { authDirectory, readInteractiveAuthConfig } from './auth-store.js';
import { probeExecutor } from './collab-executors.js';
import { personalMemoryContext, valueOf } from './memory.js';
import { harnessRuntimePath, writeHarnessConfig } from './memory-harness-install.js';
import { openCodeHistoryPath } from './opencode-responder.js';

export type BackgroundOptions = HostSelection & { role?: string; dailyLimit?: number; runtime?: string;
  agent?: string; privateChat?: boolean; switch?: boolean };
export type BackgroundBinding = SelectedAgent & { host: AgentInstance; dailyLimit: number };
const daily = z.int().min(1).max(1000);
const defaultLimit = 50;
const routes = z.object({ executor_code: PublicCodeSchema, role: AgentExecutorRoleSchema, project_code: PublicCodeSchema,
  harness_kind: z.string(), paused: z.boolean() });

export function validateBackground(options: BackgroundOptions, nativeOnly: boolean) {
  if (options.background ? !options.agent || nativeOnly || !AgentExecutorRoleSchema.optional().safeParse(options.role).success ||
      !daily.optional().safeParse(options.dailyLimit).success : options.role !== undefined || options.dailyLimit !== undefined) {
    throw new DomainError('agent_options_conflict', '后台协作需要 --agent，可选 --role fixed|preferred|backup 和 --daily-limit 1 至 1000。请单独配置 MCP、唤醒插件和采集。');
  }
}

// Only enumerate the dedicated directory. Ignore native MCP choices and other device logins.
export function backgroundBindings() {
  const root = path.join(authDirectory(), 'agent-executors');
  const bindings: BackgroundBinding[] = [];
  if (!existsSync(root)) return bindings;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
    try {
      const selected = selectedAgent(readInteractiveAuthConfig, entry.name, true);
      const host = selected.choice.instance;
      if (host?.background) bindings.push({ ...selected, host, dailyLimit: host.background.dailyLimit });
    } catch (error) {
      if (!(error instanceof DomainError && ['agent_choice_invalid', 'agent_instance_missing'].includes(error.code))) throw error;
    }
  }
  return bindings;
}

export function selectBackground(options: HostSelection) {
  if (!PublicCodeSchema.optional().safeParse(options.project).success || !PublicCodeSchema.optional().safeParse(options.agentCode).success)
    throw new DomainError('agent_invalid_input', '请核对分身和项目编码。');
  const location = hostLocation(options);
  const matches = backgroundBindings().filter(({ choice, host }) => {
    return host.harness === location.harness && host.home === location.home &&
      (!options.project || choice.project_code === options.project) && (!options.agentCode || choice.agent_code === options.agentCode);
  });
  if (matches.length > 1) throw new DomainError('agent_executor_ambiguous', '此执行器有多个绑定，请用 --agent-code 和 --project 指定。');
  if (!matches[0]) throw new DomainError('agent_instance_missing', '此执行器尚未接入后台协作，请核对登录账号、分身和项目。');
  return matches[0];
}

export async function connectBackground(options: BackgroundOptions, project: string) {
  if (!options.agent) throw new DomainError('agent_options_conflict', '请指定后台分身。');
  const { installedServiceEntry, controlService } = await import('./collab-service.js');
  installedServiceEntry();
  const { harness, home, id } = hostLocation(options);
  const runtime = harnessRuntimePath(harness, options.runtime);
  const dailyLimit = options.dailyLimit ?? defaultLimit;
  // A running tspd can host several profiles and may have been started by a different shell.
  const openCodeDb = harness === 'opencode' ? openCodeHistoryPath(home) : undefined;
  const instance = await prepareInstance(id, options.agent, project, {
    harness, home, runtime, wake: true, privateChat: !!options.privateChat, readOnly: false, requireMemoryTurn: false,
    allowPersonalExperienceWrite: false, allowProjectExperienceWrite: false,
    background: { dailyLimit, ...(openCodeDb && { openCodeDb }) },
  }, !!options.switch, options.agentCode);
  const { scope, choice } = instance;
  const mapping = choice.instance?.background;
  if (!mapping) throw new DomainError('agent_choice_invalid', '请核对后台协作绑定。');
  const probe = await probeExecutor(harness, runtime, home);
  // Keep an existing primary in place when the proposed replacement cannot run.
  if (probe.status !== 'ready' && (options.switch || probe.status !== 'model_required')) {
    throw new DomainError('agent_executor_' + probe.status, probe.detail ?? '请核对本机执行器。');
  }
  const role = options.role;
  const { route, changed } = await withDeviceProfileLock(scope.directory, async () => {
    instance.check();
    // Stage locally before registering. A rejected or unknown HTTP outcome must not activate this instance.
    const pending = path.join(scope.directory, 'pending.json');
    if (!instance.matches) writeHarnessConfig(pending, JSON.stringify(choice) + '\n');
    try {
      const receipt = routes.safeParse(valueOf(await scope.client.permissionsRequest('POST',
        '/agents/' + choice.agent_code + '/executors', { project_code: project, instance_id: scope.instanceId,
          harness_kind: harness, role, ...(options.switch && { replace: true }) })));
      if (!receipt.success || receipt.data.harness_kind !== harness || receipt.data.project_code !== project ||
          role && receipt.data.role !== role)
        throw new DomainError('agent_scope_unverified', '平台未确认执行器绑定，请检查平台版本和执行器设置。');
      instance.check();
      // A web disconnect revokes the old session. Re-enrolling the same options
      // must rotate only this listener, preserving the local daily ledger.
      const rebound = mapping.executorCode !== receipt.data.executor_code;
      if (rebound) {
        if (instance.matches) choice.id = randomUUID();
        mapping.executorCode = receipt.data.executor_code;
        writeHarnessConfig(pending, JSON.stringify(choice) + '\n');
      }
      const changed = !instance.matches || rebound;
      if (changed) renameSync(pending, scope.file);
      return { route: receipt.data, changed };
    } finally {
      if (existsSync(pending)) unlinkSync(pending);
    }
  });
  const service = await controlService('start');
  return { background: true, agentCode: choice.agent_code, handle: choice.handle, projectCode: project, harness,
    privateChat: !!options.privateChat, dailyLimit,
    role: route.role, paused: route.paused, executorCode: route.executor_code, protocol: probe.protocol,
    status: changed ? 'configured' : 'unchanged', service: service.running ? 'running' : 'stopped',
    nextStep: route.paused ? '此执行器保持暂停。请在 Agent 中心明确恢复。'
      : probe.detail ?? '用 tsp service status 查看后台监听和应答记录。' };
}

export async function releaseBackground(agentCode: string, projectCode: string) {
  if (!PublicCodeSchema.safeParse(agentCode).success || !PublicCodeSchema.safeParse(projectCode).success)
    throw new DomainError('agent_invalid_input', '请核对分身和项目编码。');
  if (process.env.TSP_AGENT_SESSION_TOKEN) throw new DomainError('agent_credentials_scoped', '请使用设备登录管理执行器。');
  const { client } = personalMemoryContext(10_000);
  return z.object({ released: z.boolean() }).parse(valueOf(await client.permissionsRequest(
    'POST', '/agents/' + agentCode + '/executors/release', { project_code: projectCode })));
}

export async function disconnectBackground(selected: BackgroundBinding) {
  const { choice, scope } = selected;
  return withDeviceProfileLock(scope.directory, async () => {
    selected.check();
    const response = valueOf(await scope.client.permissionsRequest('POST', '/agents/' + choice.agent_code + '/executors/disconnect',
      { project_code: choice.project_code, instance_id: scope.instanceId, harness_kind: selected.host.harness }));
    if (!z.object({ disconnected: z.boolean() }).safeParse(response).success) {
      throw new DomainError('agent_scope_unverified', '无法确认执行器已断开。');
    }
    selected.check();
    unlinkSync(scope.file);
    return { disconnected: true, background: true, agentCode: choice.agent_code, harness: selected.host.harness };
  });
}

// Count actual model attempts, including failures. Persist no prompt, model output, or original message identifiers.
const usage = z.strictObject({ day: z.iso.date(), charged: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(1000),
  lastReply: z.iso.datetime().optional() });
function usageFile(selected: SelectedAgent) {
  return path.join(selected.scope.directory, 'usage.json');
}
export function usageToday(selected: SelectedAgent) {
  const file = usageFile(selected);
  const now = new Date();
  const day = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  let stored;
  try {
    stored = existsSync(file) ? usage.parse(JSON.parse(readFileSync(file, 'utf8'))) : undefined;
  } catch { throw new DomainError('usage_invalid', '无法核对当日模型用量，请检查此绑定的本地用量记录。'); }
  return stored?.day === day ? stored : { day, charged: [] as string[], lastReply: stored?.lastReply };
}

export function recordUsage(selected: BackgroundBinding, request?: { task: string; code: string }) {
  selected.check();
  const entry = usageToday(selected);
  if (request) {
    const digest = agentDigest(request.task + '/' + request.code);
    if (entry.charged.includes(digest) || entry.charged.length >= selected.dailyLimit) {
      throw new DomainError('agent_executor_limit', '本次咨询已尝试或已达到每日上限，请从协作记录核对。');
    }
    entry.charged.push(digest);
  } else entry.lastReply = new Date().toISOString();
  try { writeHarnessConfig(usageFile(selected), JSON.stringify(entry) + '\n'); }
  catch { throw new DomainError('usage_invalid', '无法保存当日模型用量，请检查本地文件权限和磁盘空间。'); }
}
