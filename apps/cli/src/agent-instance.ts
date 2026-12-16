import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { threadId } from 'node:worker_threads';
import { DomainError } from '@team-synergy/domain';
import { AGENT_ONLINE_HEARTBEAT_TTL_MS } from '@team-synergy/contracts';
import { z } from 'zod';
import { instanceKey, selectedAgent, type AgentInstance, type SelectedAgent } from './agent-persona.js';
import { readInteractiveAuthConfig } from './auth-store.js';
import type { AgentToolOptions } from './agent-capabilities.js';
import { writeHarnessConfig } from './memory-harness-install.js';

export type HostSelection = { harness: string; hostHome?: string; background?: boolean; agentCode?: string; project?: string };

export function hostLocation({ harness: requested, hostHome, background }: HostSelection) {
  const harness = requested === 'claude-code' ? 'claudecode' : requested;
  if (harness !== 'codex' && harness !== 'dsh' && harness !== 'opencode' && harness !== 'claudecode' && harness !== 'antigravity') {
    throw new DomainError('agent_harness_unsupported', '请选择 codex、dsh、opencode、claudecode 或 antigravity');
  }
  if (hostHome !== undefined && (!path.isAbsolute(hostHome) || /\p{Cc}/u.test(hostHome))) {
    throw new DomainError('agent_config_invalid', '宿主配置目录必须是有效绝对路径');
  }
  if (harness === 'claudecode' && hostHome && !background) throw new DomainError('agent_config_invalid', 'Claude Code 本地项目连接由宿主 CLI 管理');
  if (harness === 'antigravity' && hostHome && background) {
    throw new DomainError('agent_config_invalid', 'Antigravity 后台使用独立 ACP 配置。--host-home 仅用于本地 MCP。');
  }
  const location = path.resolve(hostHome ?? (harness === 'codex' ? process.env.CODEX_HOME ?? path.join(homedir(), '.codex')
    : harness === 'dsh' ? process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
    : harness === 'antigravity' ? path.join(homedir(), '.gemini', 'config')
    : harness === 'claudecode' ? background ? process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude') : process.cwd()
    : path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config'), 'opencode')));
  const home = existsSync(location) ? realpathSync.native(location) : location;
  const id = instanceKey(harness, home);
  return { harness: harness as AgentInstance['harness'], home, id };
}

export function hostAgent(options: HostSelection) {
  const selected = selectedAgent(readInteractiveAuthConfig, hostLocation(options).id);
  const host = selected.choice.instance;
  if (!host) throw new DomainError('agent_instance_missing', '此客户端未接入。');
  return { ...selected, host };
}

export function instanceOptions({ choice }: SelectedAgent): AgentToolOptions {
  const host = choice.instance;
  if (!host || !choice.project_code || (host.readOnly && (host.wake || host.privateChat ||
    host.allowPersonalExperienceWrite || host.allowProjectExperienceWrite))) {
    throw new DomainError('agent_choice_invalid', '客户端接入范围无效，请重新接入。');
  }
  return { projectCode: choice.project_code, lockProject: true, readOnly: host.readOnly,
    requireMemoryTurn: host.requireMemoryTurn, allowPersonalExperienceWrite: host.allowPersonalExperienceWrite,
    allowProjectExperienceWrite: host.allowProjectExperienceWrite };
}

const statusSchema = z.enum(['starting', 'listening', 'responding', 'replied', 'manual', 'unsupported',
  'unavailable', 'model_required', 'stopped', 'online', 'offline']);
const writer = z.strictObject({ id: z.string().regex(/^\d+-\d+$/u), updated: z.number(), status: statusSchema });
const issueSchema = z.enum(['identity', 'session', 'scope', 'tools']);
export type ConnectionIssue = z.infer<typeof issueSchema>;
const health = z.strictObject({
  generation: z.uuid(), updated: z.number(), status: statusSchema, writers: z.array(writer),
  issue: issueSchema.optional(),
  lastReply: z.number().optional(), heartbeat: z.number().optional(), toolCheck: z.number().optional(),
});
type Health = z.infer<typeof health>;
export type AgentHealth = Health['status'];
const fresh = (time?: number) => time !== undefined && time <= Date.now() && Date.now() - time < AGENT_ONLINE_HEARTBEAT_TTL_MS;

// Heartbeat and the responder can belong to different host processes. Never
// serialize inputs, responses, runtime errors or the device profile here.
export function instanceHealth(selected: SelectedAgent, lane: 'mcp' | 'wake') {
  const file = path.join(selected.scope.directory, lane + '.json');
  const generation = selected.choice.id;
  const id = process.pid + '-' + threadId;
  function read() {
    try {
      const last = health.parse(JSON.parse(readFileSync(file, 'utf8')));
      if (last.generation === generation) return last;
    } catch { /* Missing diagnostics are unknown, never evidence of readiness. */ }
  }
  function report(status: AgentHealth, checked = false, issue?: ConnectionIssue) {
    try {
      const previous = read();
      const now = Date.now();
      const own = previous?.writers.find(entry => entry.id === id);
      if (!checked && own?.status === status && status !== 'replied' && now - own.updated < 10000) return;
      selected.check();
      // Closing one tab must not mark another live MCP process as stopped.
      const writers = previous?.writers.filter(entry => entry.id !== id && fresh(entry.updated)) ?? [];
      if (status !== 'offline' && status !== 'stopped') writers.unshift({ id, updated: now, status });
      const active = writers.find(entry => ['online', 'listening', 'responding', 'replied'].includes(entry.status)) ?? writers[0];
      const state: Health = { generation, writers, status: active?.status ?? status, updated: active?.updated ?? now,
        issue: !active && status === 'offline' ? issue ?? previous?.issue : undefined,
        toolCheck: checked ? now : previous?.toolCheck,
        heartbeat: status === 'online' ? now : previous?.heartbeat,
        lastReply: status === 'replied' ? now : previous?.lastReply };
      writeHarnessConfig(file, JSON.stringify(health.parse(state)) + '\n');
    } catch { /* Diagnostic failures cannot grant access or interrupt a caller. */ }
  }
  return { read, report };
}

export function instanceReport(selected: SelectedAgent) {
  const host = selected.choice.instance;
  if (!host) throw new DomainError('agent_instance_missing', '此客户端未接入。');
  const mcp = instanceHealth(selected, 'mcp').read(), listener = instanceHealth(selected, 'wake').read();
  const online = mcp?.status === 'online' && fresh(mcp.updated) && fresh(mcp.heartbeat);
  return { harness: host.harness, handle: selected.choice.handle, agentCode: selected.choice.agent_code,
    projectCode: selected.choice.project_code, privateChat: host.privateChat, readOnly: host.readOnly,
    online, connectionIssue: mcp?.issue ?? null, lastHeartbeat: mcp?.heartbeat ? new Date(mcp.heartbeat).toISOString() : null,
    lastToolCheck: mcp?.toolCheck ? new Date(mcp.toolCheck).toISOString() : null,
    wake: !host.wake ? 'disabled' : listener && fresh(listener.updated) ? listener.status : 'unverified',
    lastReply: listener?.lastReply ? new Date(listener.lastReply).toISOString() : null };
}
