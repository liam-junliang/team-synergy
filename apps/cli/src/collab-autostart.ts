import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DomainError } from '@team-synergy/domain';
import { withDeviceProfileLock } from '@team-synergy/contracts/device-session';
import { z } from 'zod';
import { authDirectory } from './auth-store.js';
import { writeHarnessConfig } from './memory-harness-install.js';

type Context = { home: string; profile: string; config: string; node: string; entry: string };
type Action = 'enable' | 'disable' | 'status';
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const plist = (s: string) => '<string>' + s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</string>';
const desktop = (s: string) => '"' + s.replace(/["\x60$\\]/gu, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%') + '"';

// Render an inspectable, per-user entry. No machine-level service, shell interpolation or account credentials.
export function loginEntry(platform: NodeJS.Platform, context: Context) {
  const { home, profile, config, node, entry } = context;
  if (Object.values(context).some(value => !path.isAbsolute(value) || /\p{Cc}/u.test(value)))
    throw new DomainError('service_autostart_invalid', '启动项需要本机绝对路径。');
  const id = 'com.team-synergy.collab.' + digest(platform === 'win32' ? home.toLowerCase() : home).slice(0, 16);
  const args = [node, entry, 'collab', 'serve', '--home', home];
  let file: string, content = '';
  if (platform === 'win32') {
    file = path.join(config, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', id + '.lnk');
  } else if (platform === 'darwin') {
    file = path.join(profile, 'Library', 'LaunchAgents', id + '.plist');
    content = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key>' + plist(id) +
      '<key>ProgramArguments</key><array>' + args.map(plist).join('') + '</array><key>RunAtLoad</key><true/></dict></plist>\n';
  } else if (platform === 'linux') {
    file = path.join(config, 'autostart', id + '.desktop');
    content = '[Desktop Entry]\nType=Application\nName=Team Synergy\nTerminal=false\nExec=' + args.map(desktop).join(' ') + '\n';
  } else throw new DomainError('service_autostart_unsupported', '当前系统不支持登录时启动。');
  return { file, content, node, entry, home, receipt: path.join(home, 'collab-service', 'login-entry.json') };
}

type Plan = ReturnType<typeof loginEntry>;
function writeLink(plan: Plan, file: string) {
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$link = (New-Object -ComObject WScript.Shell).CreateShortcut($env:TSP_LOGIN_LINK)',
    '$link.TargetPath = $env:TSP_LOGIN_NODE', '$link.Arguments = $env:TSP_LOGIN_ARGS',
    "$link.Description = 'Team Synergy background collaboration'", '$link.WindowStyle = 7', '$link.Save()',
  ].join('\n');
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, TSP_LOGIN_LINK: file, TSP_LOGIN_NODE: plan.node,
      TSP_LOGIN_ARGS: '"' + plan.entry + '" collab serve --home "' + plan.home.replace(/\\$/u, '\\\\') + '"' },
    windowsHide: true, stdio: 'ignore', timeout: 12_000,
  });
}

const receipt = z.object({ file: z.string(), hash: z.string(), plan: z.string() });
export function manageLoginEntry(plan: Plan, action: Action) {
  const { file } = plan;
  const expected = digest(JSON.stringify(plan));
  const exists = existsSync(file);
  let stored;
  let previousContent: Buffer | undefined;
  if (exists) {
    try {
      const previous = receipt.parse(JSON.parse(readFileSync(plan.receipt, 'utf8')));
      if (previous.file === file && lstatSync(file).isFile()) {
        previousContent = readFileSync(file);
        if (previous.hash === digest(previousContent)) stored = previous;
      }
    } catch { /* Unrecognized entries are never overwritten. */ }
    if (!stored) throw new DomainError('service_autostart_conflict', '登录启动项已被改动，未覆盖或移除。请检查系统启动设置。');
  }
  if (action === 'status' || action === 'enable' && stored?.plan === expected)
    return { enabled: exists, changed: false, updateRequired: exists && stored?.plan !== expected, file };
  if (action === 'disable') {
    if (exists) unlinkSync(file);
    if (existsSync(plan.receipt)) unlinkSync(plan.receipt);
    return { enabled: false, changed: exists, file };
  }
  const directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = path.join(directory, '.' + randomUUID() + path.extname(file));
  try {
    if (plan.content) writeFileSync(staging, plan.content, { flag: 'wx', mode: 0o600 });
    else writeLink(plan, staging);
    const hash = digest(readFileSync(staging));
    renameSync(staging, file);
    try { writeHarnessConfig(plan.receipt, JSON.stringify({ file, hash, plan: expected }) + '\n'); }
    catch (error) {
      // Revert only the exact shortcut we just installed. Do not remove an intervening user change.
      if (lstatSync(file).isFile() && digest(readFileSync(file)) === hash) {
        if (previousContent) {
          writeFileSync(staging, previousContent, { flag: 'wx', mode: 0o600 });
          renameSync(staging, file);
        } else unlinkSync(file);
      }
      throw error;
    }
  } finally { if (existsSync(staging)) unlinkSync(staging); }
  return { enabled: true, changed: true, file };
}

export async function autostart(action: string, entry: string) {
  if (action !== 'enable' && action !== 'disable' && action !== 'status')
    throw new DomainError('invalid_service_action', '请指定 enable、disable 或 status。');
  const home = authDirectory(), profile = homedir();
  const config = process.platform === 'win32' ? process.env.APPDATA || path.join(profile, 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || path.join(profile, '.config');
  const plan = loginEntry(process.platform, { home, profile, config, node: process.execPath, entry });
  if (action === 'status') return manageLoginEntry(plan, action);
  return withDeviceProfileLock(path.join(home, 'collab-service', 'control'), () => manageLoginEntry(plan, action));
}
