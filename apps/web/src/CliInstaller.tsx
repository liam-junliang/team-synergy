import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CopyCommand, SkillError } from './SkillShared';
import { t } from './i18n';

const platforms = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' } as const;
export type CliPlatform = keyof typeof platforms;
export const CLI_TARGETS = Object.entries(platforms) as [CliPlatform, string][];
export interface CliReleaseManifest {
  schema_version: 1;
  version: string;
  release: string;
  node_version: string;
  artifacts: Array<{ platform: CliPlatform; arch: 'x64' | 'arm64'; filename: string; sha256: string; size_bytes: number; format: 'zip' | 'tar.gz' }>;
}

export async function fetchCliReleaseManifest(): Promise<CliReleaseManifest> {
  const response = await fetch('/api/cli/manifest.json', { credentials: 'same-origin' }).catch(() => null);
  if (!response) throw new Error('暂时无法连接平台。请检查网络后重试。');
  if (!response.ok) throw new Error('无法加载 CLI 安装包，请联系平台管理员检查发布配置。');
  const data = await response.json().catch(() => null);
  if (data?.schema_version !== 1 || typeof data.version !== 'string' || typeof data.node_version !== 'string'
    || typeof data.release !== 'string' || !Array.isArray(data.artifacts)
    || data.artifacts.some((item: CliReleaseManifest['artifacts'][number]) =>
      !CLI_TARGETS.some(([value]) => value === item?.platform) || !['x64', 'arm64'].includes(item.arch))) {
    throw new Error('CLI 发布清单格式无效。');
  }
  return data;
}

export function cliInstallCommand(platform: CliPlatform, apiUrl: string): string {
  if (platform === 'win32') {
    const quoted = apiUrl.replace(/'/g, "''");
    return `$installer = Join-Path ([IO.Path]::GetTempPath()) ('tsp-install-' + [guid]::NewGuid() + '.ps1')\nInvoke-WebRequest '${quoted}/cli/install.ps1' -OutFile $installer\npowershell -NoProfile -ExecutionPolicy Bypass -File $installer -BaseUrl '${quoted}'`;
  }
  const quoted = apiUrl.replace(/'/g, "'\\''");
  return `installer="$(mktemp)"\ncurl -fsSL '${quoted}/cli/install.sh' -o "$installer" &&\nsh "$installer" --base-url '${quoted}'`;
}

function detectedPlatform(): CliPlatform {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return /Macintosh|Mac OS X/i.test(agent) ? 'darwin' : /Linux/i.test(agent) ? 'linux' : 'win32';
}

export function useCliReleaseManifest() {
  return useQuery({ queryKey: ['cli-release'], queryFn: fetchCliReleaseManifest, retry: false, staleTime: 60_000 });
}

export function CliInstaller({ apiUrl, onRemoteSetup }: { apiUrl: string; onRemoteSetup?: () => void }) {
  const [platform, setPlatform] = useState<CliPlatform>(detectedPlatform);
  const manifest = useCliReleaseManifest();
  const artifacts = manifest.data?.artifacts.filter(item => item.platform === platform) ?? [];
  return <section className="ui-surface p-4 sm:p-5">
    <h2 className="ui-section-title">1. {t('安装 CLI')}</h2>
    <div className="mb-3 mt-3 flex flex-wrap items-center gap-2" role="group" aria-label={t('选择操作系统')}>
      {CLI_TARGETS.map(([value, label]) => <button type="button" key={value} aria-pressed={platform === value} className={`ui-button ui-button-compact ${platform === value ? 'ui-button-primary' : 'ui-button-secondary'}`} onClick={() => setPlatform(value)}>{label}</button>)}
      <button type="button" className="ui-next-action ml-auto" disabled={manifest.isFetching} onClick={() => void manifest.refetch()}>{t('重新检查安装包')}</button>
    </div>
    {manifest.isPaused ? <p role="status" className="ui-help">{t('已离线，恢复连接后请重试。')}</p>
      : manifest.isPending ? <p role="status" className="text-sm text-slate-500">{t('正在检查平台发布版本…')}</p>
      : manifest.isError || artifacts.length === 0 ? <div className="space-y-2">
        {manifest.isError ? <SkillError error={manifest.error} />
          : <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">{t('暂未提供 {platform} 安装包。请联系平台管理员。', { platform: platforms[platform] })}</p>}
        <p className="ui-help">{t('已安装 tsp？直接在第 2 步授权本机。')}</p>
        {onRemoteSetup && <div className="flex flex-wrap items-center gap-2">
          <p className="ui-help">{t('查资料和协作可用 HTTP Connector。工作树和会话采集仍需本地 CLI。')}</p>
          <button type="button" className="ui-button ui-button-secondary" onClick={onRemoteSetup}>{t('打开 HTTP Connector')}</button>
        </div>}
      </div> : <>
        <p className="mb-3 text-sm leading-6 text-slate-500">{t('从当前平台下载安装包，已包含运行时，无需源码、Node.js 或 pnpm。再次执行安装脚本即可更新，保留登录与项目配置。')}</p>
        <p className="mb-3 text-xs text-slate-500">{t('版本 {version} · 可用架构：{architectures}', { version: manifest.data.version, architectures: artifacts.map(item => item.arch).join(' / ') })}</p>
        <CopyCommand command={cliInstallCommand(platform, apiUrl)} />
        <p className="mt-2 text-xs leading-5 text-slate-500">{t('脚本自动识别本机架构、校验下载文件并安装到用户目录。如果终端尚未识别 tsp，请重开终端。')}</p>
        {platform === 'win32' && <details className="mt-3 space-y-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs leading-5 text-slate-600">
          <summary className="cursor-pointer font-semibold text-slate-800">{t('Windows 安装路径与当前终端立即生效')}</summary>
          <p>{t('默认安装目录：{dir}（同时提供 tsp.ps1 与 tsp.cmd，PowerShell 下会自动优先使用 tsp.ps1 以保留空格、中文与 JSON 引号）。', { dir: '%LOCALAPPDATA%\\TeamSynergy\\cli\\bin' })}</p>
          <p>{t('不想重开 PowerShell 时，可在当前会话直接刷新 PATH：')}</p>
          <CopyCommand command={'$env:Path = "$env:LOCALAPPDATA\\TeamSynergy\\cli\\bin;$env:Path"'} copyLabel={t('复制 PATH 刷新命令')} />
        </details>}
      </>}
  </section>;
}
