import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { DomainError } from '@team-synergy/domain';
import type { Change, ManagedHostPlan, Stdio } from './agent-connect.js';
import { hostsRun, readConfig } from './agent-host-config.js';
import { harnessRuntimeVersion, writeHarnessConfig } from './memory-harness-install.js';

function conflict(): never {
  throw new DomainError('agent_mcp_conflict', 'DSH Web 已有同名或手工修改的接入配置，未覆盖。请在 Web 配置中核对并保留单个连接。');
}

function checkClient(profile: string, version: string) {
  const installed = readConfig(path.join(profile, 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'package.json'));
  if (!installed) return;
  try {
    if (JSON.parse(installed).version === version) return;
  } catch { /* Do not modify a partial installation. */ }
  throw new DomainError('agent_dsh_version_mismatch', 'DSH Web 的 MCP 客户端版本和宿主不一致，请在 Web 配置中更新至 ' + version + ' 后重试。');
}

// Keep user YAML (including comments and unevaluated !!js) byte-for-byte.
// Only a matching one-line insert emitted by this installer may be removed.
function editPatch(before: string, candidate: unknown[], desired: unknown) {
  let rows: unknown;
  try { rows = JSON.parse(before.trim() || '[]'); } catch { /* Native YAML profile. */ }
  if (Array.isArray(rows)) {
    const owned = rows.filter(row => candidate.some(entry => isDeepStrictEqual(row, entry)));
    const others = rows.filter(row => !owned.includes(row));
    const format = (items: unknown[]) => JSON.stringify(items, null, 2) + '\n';
    return { owned, rest: format(others), updated: format([...others, desired]) };
  }
  const lines = before.split(/(?<=\n)/u);
  const owned: unknown[] = [];
  const rest = lines.filter(line => {
    const entry = candidate.find(item => line.trimEnd() === '- ' + JSON.stringify(item));
    if (entry) owned.push(entry);
    return !entry;
  }).join('');
  const end = before.includes('\r\n') ? '\r\n' : '\n';
  const base = rest.replace(/^\[\][ \t]*\r?$(\n)?/mu, '');
  if (base.split(/\r?\n/u).some(line => line && !/^(?:#|\s|- )/u.test(line))) conflict();
  return { owned, rest: /^(?:\s*#.*\n)*\s*$/u.test(rest) ? base + '[]' + end : rest,
    updated: base + (base && !base.endsWith('\n') ? end : '') + '- ' + JSON.stringify(desired) + end };
}

// DSH lists inactive plugins in --dump-config too. Ignore only a literal
// top-level disable on that exact plugin. Never evaluate a profile's !!js.
function hasRemoteListener(dump: string) {
  return dump.replace(/^#.*$/gmu, '').split(/^- /mu).some(block =>
    block.includes('team-synergy-collab-dsh') &&
    !(/^ {2}name: ['"]?team-synergy-collab-dsh['"]?\r?$/mu.test(block) && /^ {2}disabled: true\r?$/mu.test(block)));
}

function inserts(source: Stdio) {
  const [entry] = source.args;
  if (!entry) conflict();
  const mcp = { id: 'tsp-agent-local', name: '@deepseek-ai/dsh-mcp-client', config: {
    serverName: 'team_synergy_local', transport: 'stdio', ...source, failOnStartupError: false, toolCallTimeoutMs: 60000,
  } };
  const plugin = { id: 'tsp-agent-dsh-wake', name: new URL('./agent-dsh.js', pathToFileURL(entry)).href,
    config: { instance: source.args.at(-1), memberHome: source.env.TSP_HOME } };
  return [{ insert: [mcp] }, { insert: [mcp, plugin] }] as const;
}

export function planDshWeb(source: Stdio, home: string, runtime: string, { wake, previous, replace, disconnect }: ManagedHostPlan): Change {
  let version: string;
  try { version = harnessRuntimeVersion('dsh', runtime, 12000); }
  catch (error) {
    if (!(error instanceof DomainError)) throw error;
    throw new DomainError(error.code, error.code === 'memory_harness_version_unsupported'
      ? '此 DSH 版本未通过 Web 配置验证，请核对 dsh --version。自动应答已验证 0.2.2-rc.5。'
      : 'DSH 版本检测失败，请检查 dsh --version 或使用 --runtime 指定宿主入口。');
  }
  if (wake && version !== '0.2.2-rc.5') throw new DomainError('agent_dsh_wake_unsupported', '当前 DSH Web 版本尚未验证自动应答。');
  const profile = path.join(home, 'profiles', 'web');
  const file = path.join(profile, 'cordis.patch.yml');
  checkClient(profile, version);
  // This native, non-evaluating command also prepares a first-run profile
  // before we edit it. Its output can contain private settings. Never log it.
  const dump = hostsRun(runtime, ['--profile', 'web', '--dump-config'], process.cwd(), { ...process.env, DSH_HOME: home });
  const before = readConfig(file);
  const variant = wake ? 1 : 0;
  const current = inserts(source), desired = current[variant];
  const older = previous ? inserts(previous) : [];
  const { owned, rest, updated } = editPatch(before, [...current, ...older], desired);
  if (owned.length > 1 || /team_synergy_local|tsp-agent-(?:local|dsh-wake)/u.test(rest) ||
    /team_synergy_local|tsp-agent-(?:local|dsh-wake)/u.test(readConfig(path.join(home, 'cordis.patch.yml')))) conflict();
  if (wake && hasRemoteListener(dump)) {
    throw new DomainError('agent_dsh_wake_conflict', '已安装远程协作插件，请先在 DSH Web 停用旧监听器，避免重复应答。');
  }
  const count = dump.match(/serverName:\s*['"]?team_synergy_local\b/gu)?.length ?? 0;
  if (count > owned.length || (owned.length && !dump.includes('team_synergy_local'))) conflict();
  const prior = older.findIndex(item => isDeepStrictEqual(owned[0], item));
  if (prior !== -1 && !replace && !disconnect) throw new DomainError('agent_mcp_conflict',
    '已识别上一版 CLI 的 DSH Web 连接。确认更新时，请在完整接入命令后加 --switch。');
  const matches = isDeepStrictEqual(owned[0], desired) || Boolean(disconnect && prior === variant);
  return {
    matches,
    apply() { writeHarnessConfig(file, updated, before); },
    remove() {
      if (!matches) conflict();
      writeHarnessConfig(file, rest, before);
    },
    rollback() {
      if (readConfig(file) === updated) writeHarnessConfig(file, before, updated);
    },
  };
}
