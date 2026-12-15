import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { DomainError } from '@team-synergy/domain';

export function readConfig(file: string): string {
  if (!existsSync(file)) return '';
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
    throw new DomainError('agent_config_invalid', '宿主配置不是可安全读取的普通文件');
  }
  return readFileSync(file, 'utf8');
}

export function hostsRun(runtime: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const script = /\.[cm]?js$/u.test(runtime);
  try {
    return execFileSync(script ? process.execPath : runtime, script ? [runtime, ...args] : args, {
      cwd, env, encoding: 'utf8', timeout: 12000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 512 * 1024,
    });
  } catch {
    throw new DomainError('agent_harness_command_failed', '宿主未完成 MCP 配置，请检查已安装版本与宿主诊断');
  }
}
