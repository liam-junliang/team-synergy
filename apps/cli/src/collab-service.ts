import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { withDeviceProfileLock } from '@team-synergy/contracts/device-session';
import { DomainError } from '@team-synergy/domain';
import { z } from 'zod';
import { agentDeviceOwner } from './agent-persona.js';
import { authDirectory, readInteractiveAuthConfig } from './auth-store.js';
import { cliVersion } from './cli-update.js';
import { backgroundBindings, usageToday, type BackgroundBinding } from './collab-bindings.js';
import { probeExecutor } from './collab-executors.js';
import { listenerHealth, startBinding } from './collab-listener.js';
import { writeHarnessConfig } from './memory-harness-install.js';

const root = () => path.join(authDirectory(), 'collab-service');
const stateFile = () => path.join(root(), 'status.json');
const stopFile = () => path.join(root(), 'stop');
const status = z.strictObject({
  generation: z.uuid(), owner: z.string().regex(/^[a-f0-9]{64}$/u), pid: z.int().positive(), started: z.iso.datetime(), updated: z.number(),
  listeners: z.array(listenerHealth),
});
type State = z.infer<typeof status>;
type Command = 'status' | 'doctor' | 'start' | 'stop' | 'restart';
function current() {
  try {
    const state = status.parse(JSON.parse(readFileSync(stateFile(), 'utf8')));
    process.kill(state.pid, 0); // Liveness only. Stop requests are addressed to a generation, never a PID.
    return state;
  } catch { return; }
}

function listenerFor(selected: BackgroundBinding, state?: State) {
  return state && state.owner === selected.scope.owner && Date.now() - state.updated < 45_000
    ? state.listeners.find(item => item.generation === selected.choice.id) : undefined;
}

function display(selected: BackgroundBinding, state?: State) {
  const { choice, host } = selected;
  const live = listenerFor(selected, state);
  let usage;
  try { usage = usageToday(selected); } catch { /* Invalid accounting blocks new model calls. */ }
  return {
    agentCode: choice.agent_code, handle: choice.handle, projectCode: choice.project_code, harness: host.harness,
    background: true, privateChat: host.privateChat, online: !!live?.online,
    role: live?.role, state: live?.online ? live.state : undefined, protocol: live?.protocol,
    wake: live?.wake ?? (state ? 'starting' : 'stopped'), heartbeat: live?.heartbeat,
    issue: usage ? live?.issue : 'usage_invalid', usedToday: usage?.charged.length, dailyLimit: selected.dailyLimit,
    lastReply: usage?.lastReply, sessionHistory: live?.sessionHistory,
  };
}

export async function inspectBinding(selected: BackgroundBinding, state = current()) {
  const { host } = selected;
  const info = display(selected, state);
  const check = await probeExecutor(host.harness, host.runtime, host.home);
  let projectBound = false;
  let sessionMode;
  try {
    const agent = await selected.runtime();
    projectBound = agent.project_bound;
    sessionMode = agent.wake_session_mode ?? 'ephemeral';
  } catch { /* Report the local check separately. */ }
  const id = projectBound && sessionMode === 'client' ? listenerFor(selected, state)?.clientConversation : undefined;
  const resume = host.harness === 'codex' ? 'codex resume' : host.harness === 'claudecode' ? 'claude --resume'
    : host.harness === 'opencode' ? 'opencode --session' : host.harness === 'antigravity' ? 'agy --conversation' : undefined;
  const environment = host.harness === 'codex' ? { CODEX_HOME: host.home }
    : host.harness === 'claudecode' ? { CLAUDE_CONFIG_DIR: host.home }
      : host.harness === 'opencode' ? { OPENCODE_DB: host.background?.openCodeDb }
      : host.harness === 'dsh' ? { DSH_HOME: host.home } : undefined;
  return { ...info, projectBound, sessionMode, protocol: check.protocol, capability: check.status,
    ...(id && { lastClientSession: { id, runtime: host.runtime, environment, ...(resume && { resume: resume + ' ' + id }) } }),
    nextStep: !projectBound ? '请核对本机登录、网络和项目共享。'
      : check.detail ?? (!state ? '用 tsp service start 启动服务。'
        : info.issue === 'unauthorized' ? '请核对设备登录和平台授权。确认后运行 tsp service restart。'
        : info.issue === 'usage_invalid' ? '此绑定已暂停应答。请核对本地用量记录、文件权限和磁盘空间。'
        : info.issue ? '检查平台版本、执行器绑定和登录权限后重试。'
        : info.sessionHistory === 'unconfirmed' ? '客户端未返回可用的会话编号。请在客户端历史或平台协作记录中核对。'
        : info.sessionHistory === 'not_saved' && host.harness === 'opencode'
          ? '未保存 OpenCode 会话。请确认历史库可用，在设置 OPENCODE_DB 的终端重新接入对应执行器。'
        : info.sessionHistory === 'not_saved' ? '上次自动应答未能保存客户端会话。请查看平台协作记录，核对客户端版本及存储配置。'
        : info.wake === 'limit_reached' ? '已达当日上限，请人工处理剩余咨询。'
        : info.state === 'paused' ? '该执行器已暂停，请在 Agent 中心管理。'
        : info.state === 'standby' ? '当前处于待命状态，请在 Agent 中心核对选中的执行器。'
        : '请在协作记录中核对应答结果。') };
}

async function report(doctor: boolean) {
  const state = current();
  const bindings = readInteractiveAuthConfig()?.device_token ? backgroundBindings() : [];
  const results = [];
  for (const selected of bindings) results.push(doctor ? await inspectBinding(selected, state) : display(selected, state));
  return { running: !!state, pid: state?.pid, started: state?.started, bindings: results };
}

function collabEntry() {
  return fileURLToPath(new URL('../../tspd/dist/index.js', import.meta.url));
}

// Fail before reserving a fixed route, replacing a working host or stopping a running version.
export function installedServiceEntry(entry = collabEntry()) {
  checkSource();
  try {
    const manifest = JSON.parse(readFileSync(path.resolve(path.dirname(entry), '..', 'package.json'), 'utf8'));
    if (manifest.name === '@team-synergy/tspd' && manifest.version === cliVersion().version && statSync(entry).isFile()) return entry;
  } catch { /* Missing and incomplete packages have the same recovery path. */ }
  throw new DomainError('service_install_missing', '请安装包含同版本 tsp 和 tspd 的完整发行包。');
}

function loginRequired() {
  const profile = readInteractiveAuthConfig();
  if (!profile?.device_token) throw new DomainError('login_required', '请先使用 tsp auth login 登录设备。');
  return profile;
}
function checkSource() {
  if (process.env.TSP_AGENT_SESSION_TOKEN || process.env.TSP_CODEX_WAKE_CHILD === '1')
    throw new DomainError('agent_credentials_scoped', '请从设备登录终端管理协作服务。');
}
async function launch(entry: string) {
  const owner = agentDeviceOwner(loginRequired());
  const existing = current();
  if (existing?.owner === owner && Date.now() - existing.updated < 45_000) return;
  if (existing) await stop();
  // Keep the desktop login environment for installed host discovery, never inherit per-run platform overrides.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'SystemDrive', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'PATH', 'LANG',
    'LC_ALL', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'HTTPS_PROXY', 'HTTP_PROXY',
    'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.TSP_HOME = authDirectory();
  const child = spawn(process.execPath, [entry, 'collab', 'serve'], {
    cwd: path.dirname(process.execPath), env, detached: true, windowsHide: true, stdio: 'ignore',
  });
  await once(child, 'spawn');
  child.unref();
  for (let i = 0; i < 100; i++) {
    if (current()?.owner === owner) return;
    if (child.exitCode !== null) break;
    await delay(100);
  }
  throw new DomainError('service_start_failed', '未确认后台服务启动，请用 tspd collab serve 检查本机安装。');
}

async function stop() {
  const previous = current();
  if (!previous) return;
  writeHarnessConfig(stopFile(), previous.generation);
  for (let i = 0; i < 120; i++) {
    if (current()?.generation !== previous.generation) {
      // The status snapshot is removed during teardown. Wait for Windows to release the
      // process working directory as well, especially before uninstalling or changing profiles.
      if (process.platform !== 'win32') return;
      try { process.kill(previous.pid, 0); } catch { return; }
    }
    await delay(100);
  }
  throw new DomainError('service_stop_pending', '已请求后台停止，仍在关闭连接。请稍后查看 tsp service status。');
}

export async function controlService(action: Command) {
  checkSource();
  if (action === 'status' || action === 'doctor') return report(action === 'doctor');
  return withDeviceProfileLock(path.join(root(), 'control'), async () => {
    const entry = action === 'stop' ? undefined : installedServiceEntry();
    if (action !== 'start') await stop();
    if (entry) await launch(entry);
    return report(false);
  });
}

export async function serviceLogin(action: string) {
  checkSource();
  if (action === 'enable') loginRequired();
  const { autostart } = await import('./collab-autostart.js');
  return autostart(action, action === 'enable' ? installedServiceEntry() : collabEntry());
}

// The OS releases the SQLite write lock if the daemon crashes. No port, token file or process termination is needed.
export async function serveCollaboration() {
  checkSource();
  const owner = agentDeviceOwner(loginRequired());
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import('node:sqlite');
  const lock = new DatabaseSync(path.join(root(), 'service.sqlite'));
  try { lock.exec('BEGIN IMMEDIATE'); }
  catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) throw new DomainError('service_running', '该登录目录的后台服务已启动。');
    throw error;
  }
  const active = new Map<string, ReturnType<typeof startBinding>>();
  const retiring = new Set<Promise<void>>();
  const generation = randomUUID();
  const started = new Date().toISOString();
  let closing = false;
  let changed = true;
  let lastWrite = 0;
  function mark() { changed = true; }
  function finish() { closing = true; }
  function drop(key: string) {
    const binding = active.get(key);
    if (!binding) return;
    active.delete(key);
    const done = binding.close().catch(() => {}).finally(() => retiring.delete(done));
    retiring.add(done);
    mark();
  }
  function reconcile() {
    const now = readInteractiveAuthConfig();
    if (!now || agentDeviceOwner(now) !== owner) return finish();
    const desired = new Map(backgroundBindings().map(binding => [binding.choice.id, binding]));
    for (const key of active.keys()) if (!desired.has(key)) drop(key);
    for (const [key, selected] of desired) {
      const running = active.get(key);
      if (!running) { active.set(key, startBinding(selected, mark)); mark(); }
      else running.tick();
    }
  }
  function publish() {
    const state: State = { generation, owner, pid: process.pid, started, updated: Date.now(), listeners: [...active.values()].map(v => v.health) };
    writeHarnessConfig(stateFile(), JSON.stringify(status.parse(state)) + '\n');
    changed = false;
    lastWrite = state.updated;
  }
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
  try {
    let nextScan = 0;
    while (!closing) {
      if (existsSync(stopFile()) && readFileSync(stopFile(), 'utf8') === generation) break;
      if (Date.now() >= nextScan) {
        reconcile();
        nextScan = Date.now() + 1500;
      }
      if (changed || Date.now() - lastWrite > 15_000) publish();
      if (!closing) await delay(250);
    }
  } finally {
    process.off('SIGINT', finish);
    process.off('SIGTERM', finish);
    for (const key of active.keys()) drop(key);
    await Promise.allSettled(retiring);
    try {
      if (current()?.generation === generation) unlinkSync(stateFile());
      if (existsSync(stopFile()) && readFileSync(stopFile(), 'utf8') === generation) unlinkSync(stopFile());
    } finally { lock.close(); }
  }
}
