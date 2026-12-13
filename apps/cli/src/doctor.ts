import type { Command } from 'commander';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createApiClient } from './api-client.js';
import { authDirectory, authFilePath, interactiveProfileIssue, readAuthConfig } from './auth-store.js';
import { deviceLoginHelp } from './browser-auth.js';
import { cliVersion } from './cli-update.js';
import { normalizeApiUrl } from './device-identity.js';
import {
  configuredApiUrl,
  configuredDeviceToken,
  configuredDeviceTokenSource,
  configuredHomeDir,
  configuredPrincipalCode,
  configuredWorkspacesDir,
  detectedLegacyEnvVars,
} from './env.js';
import { identifyBoundProject } from './project-binding.js';
import { isCliTimingEnabled, recordRequestTiming } from './timing.js';

export interface DoctorPathEntry {
  directory: string;
  files: string[];
  active: boolean;
}

export interface DoctorIssue {
  code: string;
  severity: 'error' | 'warn';
  message: string;
  hint: string;
}

export function scanPathTspBinaries(pathEnv = process.env.PATH ?? '', platform = process.platform): {
  entries: DoctorPathEntry[];
  duplicate_conflict: boolean;
} {
  const candidates = platform === 'win32'
    ? ['tsp.ps1', 'tsp.cmd', 'tsp.exe', 'tsp.bat']
    : ['tsp'];
  const dirs = pathEnv.split(path.delimiter).map((item) => item.trim()).filter(Boolean);
  const seenDirs = new Set<string>();
  const entries: DoctorPathEntry[] = [];

  for (const rawDir of dirs) {
    const resolved = path.resolve(rawDir);
    const dedupeKey = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenDirs.has(dedupeKey)) continue;
    seenDirs.add(dedupeKey);
    const found: string[] = [];
    for (const name of candidates) {
      const fullPath = path.join(resolved, name);
      if (existsSync(fullPath)) found.push(fullPath);
    }
    if (found.length > 0) {
      entries.push({
        directory: resolved,
        files: found,
        active: entries.length === 0,
      });
    }
  }
  return {
    entries,
    duplicate_conflict: entries.length > 1,
  };
}

function safeNormalizeUrl(raw: string | undefined | null): string | null {
  if (!raw?.trim()) return null;
  try {
    return normalizeApiUrl(raw.trim());
  } catch {
    return raw.trim().replace(/\/+$/, '');
  }
}

function redactUrlForDiagnostics(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '<invalid_url>';
  }
}

export function registerDoctorCommand(
  program: Command,
  helpers: {
    printResult: (result: { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; details?: unknown } }) => void;
    failResult: (error: unknown) => { ok: false; error: { code: string; message: string; details?: unknown } };
  },
): void {
  program
    .command('doctor')
    .description('一键体检：检查 tsp 路径与版本、多副本冲突、API 连通性、登录身份及项目绑定状态')
    .option('--offline', '跳过远端健康与身份连通性探测')
    .option('--timeout <ms>', '连通性探测超时毫秒数（默认 10000）', '10000')
    .action(async (opts: { offline?: boolean; timeout?: string }) => {
      try {
        const timeoutMs = Number(opts.timeout ?? '10000');
        const boundedTimeout = Number.isFinite(timeoutMs) && timeoutMs >= 500 && timeoutMs <= 120_000 ? timeoutMs : 10_000;
        const versionInfo = cliVersion();
        const entryPath = fileURLToPath(new URL('./index.js', import.meta.url));
        const pathScan = scanPathTspBinaries();
        const authConfig = readAuthConfig();
        const envApiUrl = configuredApiUrl();
        const tokenSource = configuredDeviceTokenSource();
        const explicitToken = configuredDeviceToken();
        const explicitPrincipal = configuredPrincipalCode();
        const legacyEnvVars = detectedLegacyEnvVars();

        let boundInfo: ReturnType<typeof identifyBoundProject> = null;
        let bindingError: string | null = null;
        try {
          boundInfo = identifyBoundProject(process.cwd());
        } catch (error) {
          bindingError = error instanceof Error ? error.message : String(error);
        }

        const effectiveApiRaw = envApiUrl || authConfig?.api_url || boundInfo?.binding.api_url || '';
        let effectiveApiUrl: string | null = null;
        let apiUrlError: string | null = null;
        if (effectiveApiRaw) {
          try {
            effectiveApiUrl = normalizeApiUrl(effectiveApiRaw);
          } catch (error) {
            apiUrlError = error instanceof Error ? error.message : String(error);
          }
        }

        const authApiUrl = safeNormalizeUrl(authConfig?.api_url);
        const boundApiUrl = safeNormalizeUrl(boundInfo?.binding.api_url);
        const apiUrlMismatch = Boolean(
          (effectiveApiUrl && authApiUrl && effectiveApiUrl !== authApiUrl)
          || (effectiveApiUrl && boundApiUrl && effectiveApiUrl !== boundApiUrl),
        );

        const effectiveCredentialSource = explicitToken
          ? tokenSource
          : explicitPrincipal
            ? 'TSP_PRINCIPAL_CODE'
            : authConfig
              ? 'device_profile'
              : 'none';

        const issues: DoctorIssue[] = [];
        if (pathScan.duplicate_conflict) {
          issues.push({
            code: 'duplicate_tsp_on_path',
            severity: 'warn',
            message: `PATH 中存在 ${pathScan.entries.length} 个不同目录的 tsp 安装副本，实际命中 ${pathScan.entries[0]?.directory}`,
            hint: '建议清理旧副本或将受管目录置于 PATH 最前，避免旧版本遮蔽新版本。',
          });
        }
        if (apiUrlError) {
          issues.push({
            code: 'api_url_invalid',
            severity: 'error',
            message: `配置的 API 地址无效：${apiUrlError}`,
            hint: '请检查 TSP_API_URL（或 auth.json 中的 api_url），确认其为合法的 HTTP(S) 地址。',
          });
        } else if (!effectiveApiUrl) {
          issues.push({
            code: 'api_url_missing',
            severity: 'error',
            message: '未配置平台 API 地址（TSP_API_URL / auth.json / 工作区绑定均为空）',
            hint: '请设置 TSP_API_URL，或在网页「接入 Agent → 本地 CLI」复制并执行完整授权命令。',
          });
        }
        if (!authConfig && !explicitToken && !explicitPrincipal) {
          issues.push({
            code: 'auth_not_logged_in',
            severity: 'error',
            message: '当前未检测到登录凭据或令牌',
            hint: deviceLoginHelp,
          });
        } else if (!authConfig && effectiveApiUrl) {
          issues.push({
            code: 'agent_login_required',
            severity: 'warn',
            message: '当前终端使用环境变量。本机 Agent 工具还需要设备登录档案。',
            hint: deviceLoginHelp,
          });
        } else if (authConfig) {
          const issue = interactiveProfileIssue(authConfig);
          if (issue) issues.push({
            code: issue.code,
            severity: 'warn',
            message: '本机 Agent 工具无法使用当前终端身份。',
            hint: issue.message,
          });
        }
        if (apiUrlMismatch) {
          issues.push({
            code: 'api_url_mismatch',
            severity: 'warn',
            message: '环境变量、本机登录地址或工作区绑定 API 地址不一致',
            hint: '核对 TSP_API_URL、auth.json 与 .agent/bound-project.yaml 中的 api_url 是否指向同一平台。',
          });
        }
        if (bindingError) {
          issues.push({
            code: 'project_binding_invalid',
            severity: 'warn',
            message: `工作区项目绑定文件解析失败：${bindingError}`,
            hint: '请先备份 .agent/bound-project.yaml，从原始备份恢复绑定，再执行 `tsp project current` 核对。没有备份时请使用独立目录，避免丢失工作空间编码。',
          });
        }
        if (legacyEnvVars.length > 0) {
          issues.push({
            code: 'legacy_env_vars_in_use',
            severity: 'warn',
            message: `检测到已废弃的旧前缀环境变量：${legacyEnvVars.join(', ')}（当前版本已不再读取）`,
            hint: '请替换为统一的 TSP_* 前缀（如 TSP_API_URL、TSP_PRINCIPAL_CODE、TSP_HOME、TSP_WORKSPACES_DIR），并清理旧变量。',
          });
        }

        const connectivity: {
          skipped: boolean;
          api_url: string | null;
          health_ok: boolean | null;
          health_status: number | null;
          health_ms: number | null;
          health_error: string | null;
          auth_ok: boolean | null;
          auth_ms: number | null;
          account: string | null;
          display_name: string | null;
          auth_error: string | null;
        } = {
          skipped: Boolean(opts.offline),
          api_url: effectiveApiUrl,
          health_ok: null,
          health_status: null,
          health_ms: null,
          health_error: null,
          auth_ok: null,
          auth_ms: null,
          account: null,
          display_name: null,
          auth_error: null,
        };

        if (!opts.offline && effectiveApiUrl) {
          const healthStart = performance.now();
          try {
            const response = await fetch(`${effectiveApiUrl}/health`, {
              method: 'GET',
              redirect: 'error',
              signal: AbortSignal.timeout(boundedTimeout),
            });
            const httpMs = Math.round((performance.now() - healthStart) * 10) / 10;
            connectivity.health_status = response.status;
            connectivity.health_ms = httpMs;
            const parseStart = performance.now();
            const body = await response.json().catch(() => null) as { status?: string } | null;
            const parseMs = Math.round((performance.now() - parseStart) * 10) / 10;
            connectivity.health_ok = response.ok && body?.status === 'ok';
            recordRequestTiming({
              method: 'GET',
              path: '/health',
              status: response.status,
              auth_ms: 0,
              http_ms: httpMs,
              parse_ms: parseMs,
              total_ms: Math.round((httpMs + parseMs) * 10) / 10,
            });
            if (!connectivity.health_ok) {
              connectivity.health_error = `HTTP ${response.status}`;
              issues.push({
                code: 'health_check_failed',
                severity: 'error',
                message: `平台健康接口异常（${effectiveApiUrl}/health，HTTP ${response.status}）`,
                hint: '请核对 API 地址是否包含正确的 /api 前缀以及服务端运行状态。',
              });
            }
          } catch (error) {
            const elapsed = Math.round((performance.now() - healthStart) * 10) / 10;
            connectivity.health_ok = false;
            connectivity.health_ms = elapsed;
            connectivity.health_error = error instanceof Error ? error.message : String(error);
            recordRequestTiming({
              method: 'GET',
              path: '/health',
              status: null,
              auth_ms: 0,
              http_ms: elapsed,
              parse_ms: 0,
              total_ms: elapsed,
              error: connectivity.health_error,
            });
            issues.push({
              code: 'health_unreachable',
              severity: 'error',
              message: `无法连通平台健康接口：${effectiveApiUrl}/health（${connectivity.health_error}）`,
              hint: '检查网络连接、代理环境变量或尝试加 `--timing` 排查建连耗时。',
            });
          }

          if (authConfig || explicitToken || explicitPrincipal) {
            const authStart = performance.now();
            const api = createApiClient({
              baseUrl: effectiveApiUrl,
              requestTimeoutMs: boundedTimeout,
              ...(explicitPrincipal ? { principalCode: explicitPrincipal } : {}),
            });
            const whoami = await api.whoami();
            connectivity.auth_ms = Math.round((performance.now() - authStart) * 10) / 10;
            if (whoami.ok) {
              connectivity.auth_ok = true;
              connectivity.account = typeof whoami.data.account === 'string' ? whoami.data.account : null;
              connectivity.display_name = typeof whoami.data.display_name === 'string' ? whoami.data.display_name : null;
            } else {
              connectivity.auth_ok = false;
              connectivity.auth_error = `${whoami.error.code}: ${whoami.error.message}`;
              issues.push({
                code: 'auth_check_failed',
                severity: 'error',
                message: `身份校验失败：${connectivity.auth_error}`,
                hint: deviceLoginHelp,
              });
            }
          }
        }

        const hasError = issues.some((item) => item.severity === 'error');
        helpers.printResult({
          ok: true,
          data: {
            healthy: !hasError,
            binary: {
              exec_path: process.execPath,
              entry_path: entryPath,
              version: versionInfo.version,
              release: versionInfo.release,
              source_revision: versionInfo.source_revision,
            },
            path_binaries: pathScan.entries,
            duplicate_conflict: pathScan.duplicate_conflict,
            env: {
              api_url_override: envApiUrl ? redactUrlForDiagnostics(envApiUrl) : null,
              principal_override: explicitPrincipal || null,
              home_override: configuredHomeDir() || null,
              workspaces_dir_override: configuredWorkspacesDir() || null,
              timing_enabled: isCliTimingEnabled(),
              legacy_env_vars: legacyEnvVars,
            },
            auth: {
              config_dir: authDirectory(),
              auth_file: authFilePath(),
              logged_in: Boolean(authConfig || explicitToken || explicitPrincipal),
              device_profile_present: Boolean(authConfig?.device_token),
              credential_source: effectiveCredentialSource,
              api_url: authApiUrl,
              user_code: explicitPrincipal || authConfig?.user_code || null,
              device_name: authConfig?.device_name ?? null,
              renewable: Boolean(authConfig?.refresh_token),
              access_expires_at: authConfig?.access_expires_at ?? null,
              session_expires_at: authConfig?.session_expires_at ?? null,
            },
            workspace: {
              cwd: process.cwd(),
              bound: Boolean(boundInfo),
              binding_file: boundInfo?.path ?? null,
              project_code: boundInfo?.binding.project_code ?? null,
              bound_api_url: boundApiUrl,
              api_url_mismatch: apiUrlMismatch,
              ...(bindingError ? { error: bindingError } : {}),
            },
            connectivity,
            issues,
          },
        });
      } catch (error) {
        helpers.printResult(helpers.failResult(error));
        process.exitCode = 1;
      }
    });
}
