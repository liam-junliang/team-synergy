#!/usr/bin/env node
import { registerDbCheckOrphans } from './db-check-orphans.js';
import { registerDbPlanTenants } from './db-plan-tenants.js';
import { registerAdminRecoveryCommands } from './admin-recovery.js';
import { registerAuditCommands } from './audit-export.js';
import { Command } from 'commander';
import { createWorkspace, cleanupWorkspace, identifyWorkspace } from '@team-synergy/integrations';
import { renderContextPackFromTask, type RemoteTaskShape } from './pack.js';
import { createApiClient, apiUrlConfigured, unwrapApiResult } from './api-client.js';
import { loadTaskMaterials } from './task-materials.js';
import { createAttachmentCheck, publishAttachedContext, recoverTaskContext } from './task-recovery.js';
import { authFilePath, clearCurrentAuthConfig, readAuthConfig, readInteractiveAuthConfig, saveAuthConfig } from './auth-store.js';
import { identifyExistingCliDevice, normalizeApiUrl, readOrCreateDeviceIdentity } from './device-identity.js';
import { registerDoctorCommand } from './doctor.js';
import {
  configuredApiUrl,
  configuredDeviceToken,
  configuredDeviceTokenSource,
  configuredPrincipalCode,
  configuredWorkspacesDir,
} from './env.js';
import { enableCliTiming, flushCliTimingReport } from './timing.js';
import { deviceLoginHelp, loginThroughBrowser, type CliLoginResult } from './browser-auth.js';
import { DeviceSessionError, localDeviceSession, secureDeviceRenewalEndpoint } from '@team-synergy/contracts/device-session';
import { collectHandoffUploadPlan } from './handoff-upload.js';
import { registerHandoverCommands } from './handover.js';
import { registerArchitectureCommands } from './architecture.js';
import { registerPermissionCommands } from './permissions.js';
import { registerTestingCommands } from './testing.js';
import { defectReportEvidence, type DefectEvidenceOptions } from './defect-evidence.js';
import { registerSkillCommands } from './skills.js';
import { registerIntakeCommands } from './intake.js';
import { registerMemoryCommands } from './memory.js';
import { registerAgentToolCommands, registerProjectMaterialCommands } from './agent-tools.js';
import { documentPlacementGuide } from './agent-capabilities.js';
import { registerCodeUnderstandingCommands } from './code-understanding.js';
import { prepareRunSkillContext, readRunSkillManifest } from './skill-context.js';
import { generateWorkspaceGuidance, checkWorkspaceGuidance } from './guidance.js';
import { DomainError } from '@team-synergy/domain';
import {
  ArtifactKindSchema,
  DefectSeveritySchema,
  DefectStatusSchema,
  EvidenceResultSchema,
  EvidenceTypeSchema,
  ProfileSchema,
  PUBLIC_CODE_BYTE_LENGTH,
  PublicCodeSchema,
  TASK_ACCEPTANCE_MAX_BYTES,
  TaskAcceptanceRefsSchema,
  TaskSourceSchema,
  TaskStartReviewCommandSchema,
  TaskStatusSchema,
  TaskWebWorkflowCommandSchema,
  parseTaskAcceptance,
  publicCodeFromBytes,
} from '@team-synergy/contracts';
import { z } from 'zod';
import { spawnSync, spawn } from 'node:child_process';
import { cliVersion, notifyCliUpdate, runCliUpdate } from './cli-update.js';
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';

/**
 * tsp：人、脚本与所有 Agent 的通用 CLI 入口（docs/06）。
 * 机器模式稳定输出 JSON：{ ok: true, data } 或 { ok: false, error: { code, message, details } }。
 * 修复批（TASK-106）：
 * - 枚举选项一律 Zod 解析，移除类型逃逸（review 重要项 5）；
 * - 命令解析错误也输出 JSON envelope（review 重要项 6）；
 * - claim 集成真实 worktree 创建（review 重要项 7），失败补偿清理；
 * - 引用检查 fail closed，--force 显式覆盖（review 阻断 6）。
 */

const program = new Command();
const HandoffDocumentKindSchema = z.enum(['doc', 'api', 'diagram', 'general', 'integration', 'deployment', 'data', 'operations', 'release']);

program
  .name('tsp')
  .description('Team Synergy CLI — 项目事实的通用操作入口')
  .version(cliVersion().version)
  .option('--timing', '在 stderr 输出请求各阶段耗时（鉴权 / HTTP / 解析 / 总耗时），亦可用 TSP_TIMING=1 开启')
  .exitOverride();

program.command('version').description('查看 CLI 版本、安装包标识与源码提交').action(() => {
  printResult({ ok: true, data: cliVersion() });
});

program.command('update')
  .description('检查、升级或回退平台安装包')
  .option('--check', '立即查询可用更新')
  .option('--rollback', '切换到上一次安装')
  .option('--yes', '明确确认切换，用于非交互终端')
  .action(async (options: { check?: boolean; rollback?: boolean; yes?: boolean }) => {
    printResult({ ok: true, data: await runCliUpdate(options, readAuthConfig()?.api_url) });
  });

program.hook('preAction', async (rootProgram, command) => {
  if (rootProgram.opts<{ timing?: boolean }>().timing) enableCliTiming(true);
  // Rejected drafts and local recovery must not trigger an unrelated update check.
  if (command.parent?.name() === 'task' && ['create', 'recover'].includes(command.name())) return;
  if (!['update', 'version', 'mcp', 'tspd', 'doctor', 'codex-hook'].includes(command.name())) await notifyCliUpdate();
});

// ---- 全局配置：身份、数据库、仓库与工作区根 ----
function principalCode(): string {
  return configuredPrincipalCode()
    || readAuthConfig()?.user_code
    || '';
}

function createPublicCode(): string {
  return publicCodeFromBytes(randomBytes(PUBLIC_CODE_BYTE_LENGTH));
}

type CliErrorResult = { ok: false; error: { code: string; message: string; details?: unknown } };
type CliSuccessResult<T> = { ok: true; data: T };

function printResult<T>(result: CliErrorResult | CliSuccessResult<T>): void {
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

function failResult(e: unknown): CliErrorResult {
  if (e instanceof DeviceSessionError) return { ok: false, error: { code: e.code, message: e.message } };
  if (e instanceof DomainError) {
    const domainError: DomainError & { details?: unknown } = e;
    return {
      ok: false,
      error: {
        code: domainError.code,
        message: domainError.message,
        ...(domainError.details ? { details: domainError.details } : {}),
      },
    };
  }
  return { ok: false, error: { code: 'internal_error', message: e instanceof Error ? e.message : String(e) } };
}

function requireApiClient() {
  if (!apiUrlConfigured()) {
    throw new DomainError('api_required', '需要配置 TSP_API_URL 或先执行 tsp auth login 生成本机 auth.json', {
      env: 'TSP_API_URL',
      auth_file: authFilePath(),
    });
  }
  const explicitPrincipal = configuredPrincipalCode();
  return createApiClient({
    baseUrl: configuredApiUrl(),
    ...(explicitPrincipal ? { principalCode: explicitPrincipal } : {}),
  });
}

function requireAuthApiUrl(): string {
  const configured = configuredApiUrl() || readAuthConfig()?.api_url || '';
  if (!configured) {
    throw new DomainError('api_required', '需要配置 TSP_API_URL 或先执行 tsp auth login 生成本机 auth.json', {
      env: 'TSP_API_URL',
      auth_file: authFilePath(),
    });
  }
  return configured;
}

function requireProfileForAccountChange() {
  const profile = readInteractiveAuthConfig();
  if (!profile) throw new DomainError('auth_not_logged_in', '本机尚未登录。' + deviceLoginHelp);
  const api = configuredApiUrl();
  if (api && normalizeApiUrl(api) !== normalizeApiUrl(profile.api_url)) {
    throw new DomainError('auth_profile_mismatch', '终端与本机登录档案指向不同平台。请核对 TSP_API_URL 和 TSP_HOME，再用 tsp auth status 确认账号。');
  }
  return profile;
}


/** Zod 枚举解析：失败返回 null（调用方输出机器可读错误） */
function parseEnum<S extends z.ZodType<string>>(schema: S, value: string): z.output<S> | null {
  const r = schema.safeParse(value);
  return r.success ? r.data : null;
}

const roundHelp = '使用 tsp defect list 返回的 round_code 校验轮次，首次为 null 时用 --expected-round first';
function parseExpectedRound(raw?: string) {
  if (raw === 'first') return null;
  if (raw !== undefined && !PublicCodeSchema.safeParse(raw).success) {
    throw new DomainError('validation_failed', '请使用 tsp defect list 返回的 round_code，首次修复请用 --expected-round first。');
  }
  return raw;
}

/** 主仓库 HEAD（供 worktree 基线） */
function repoHead(repoPath: string): string {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoPath, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new DomainError('repo_head_unavailable', `无法读取主仓库 HEAD：${repoPath}`, { stderr: r.stderr?.trim() });
  }
  return r.stdout.trim();
}

/** 解析验收标准 JSON（机器模式错误） */
function parseAcceptanceJson(raw: string): Array<{ id: string; text: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DomainError('acceptance_invalid', '验收标准不是合法 JSON');
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((a) => a && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string' && typeof (a as { text?: unknown }).text === 'string')
  ) {
    throw new DomainError('acceptance_invalid', '验收标准形状错误：需要 [{"id":"AC-1","text":"..."}]');
  }
  return parsed as Array<{ id: string; text: string }>;
}

const acceptanceFileHelp = '从 UTF-8 JSON 文件读取验收标准（最多 1 MiB），用 --acceptance-file - 从管道读取。不能与 --acceptance 同用。';

async function readTaskAcceptanceFile(file: string) {
  const stdin = file === '-';
  if (stdin && process.stdin.isTTY) {
    throw new DomainError('acceptance_required', '--acceptance-file - 需要通过管道输入 JSON，或将 - 换成文件路径。');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    if (!stdin && !statSync(file).isFile()) throw new DomainError('input_file_unreadable', '请提供可读取的验收标准文件。');
    const source = stdin ? process.stdin : createReadStream(file, { end: TASK_ACCEPTANCE_MAX_BYTES });
    for await (const chunk of source) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > TASK_ACCEPTANCE_MAX_BYTES) throw new DomainError('validation_failed', '验收标准输入不能超过 1 MiB。');
      chunks.push(bytes);
    }
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError('input_file_unreadable', stdin ? '无法读取标准输入。' : '无法读取验收标准文件，请核对路径和权限。');
  }
  try {
    // Decode once so UTF-8 sequences split across chunks and an optional BOM are handled together.
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch {
    throw new DomainError('acceptance_invalid', '请使用 UTF-8 编码的验收标准 JSON。');
  }
}

async function taskAcceptance({ acceptance, acceptanceFile }: { acceptance?: string; acceptanceFile?: string }) {
  if (acceptance !== undefined && acceptanceFile !== undefined) {
    throw new DomainError('validation_failed', '--acceptance 与 --acceptance-file 不能同时使用。');
  }
  const raw = acceptanceFile === undefined ? acceptance : await readTaskAcceptanceFile(acceptanceFile);
  if (raw === undefined) return;
  const result = parseTaskAcceptance(parseAcceptanceJson(raw));
  if (!result.success) throw new DomainError(result.code, result.message, acceptanceFile === undefined ? result.details : undefined);
  return result.data;
}

function parseStringArrayJson(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DomainError('invalid_json_array', '参数必须是合法 JSON 数组');
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new DomainError('invalid_json_array', '参数必须是字符串 JSON 数组');
  }
  return parsed.map((item) => item.trim()).filter(Boolean);
}

function readTextInputFile(filePath: string, maxBytes?: number): string {
  try {
    const file = path.resolve(filePath);
    if (maxBytes && statSync(file).size > maxBytes) throw new DomainError('validation_failed', '验收项编号文件不能超过 1 MiB。');
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError('input_file_unreadable', `无法读取输入文件：${filePath}（${error instanceof Error ? error.message : String(error)}）`);
  }
}

function readJsonObjectFile(filePath: string): Record<string, unknown> {
  const raw = readTextInputFile(filePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DomainError('input_file_invalid_json', `输入文件不是合法 JSON：${filePath}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DomainError('input_file_invalid_json', `输入文件必须是 JSON 对象：${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function parseIntOption(raw: string, flag: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new DomainError('validation_failed', `${flag} 必须是 ${min} 到 ${max} 的整数`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new DomainError('validation_failed', `${flag} 必须是 ${min} 到 ${max} 的整数`);
  }
  return value;
}

function compactTaskSummary(item: Record<string, unknown>): Record<string, unknown> {
  const acceptance = Array.isArray(item.acceptance) ? item.acceptance : [];
  return {
    task_code: item.task_code,
    ...(item.project_code !== undefined ? { project_code: item.project_code } : {}),
    feature_code: item.feature_code,
    defect_code: item.defect_code ?? null,
    title: item.title,
    profile: item.profile,
    source: item.source,
    status: item.status,
    assignee_principal_code: item.assignee_principal_code ?? null,
    acceptance_count: acceptance.length,
    base_snapshot: item.base_snapshot,
    created_at: item.created_at,
    completed_at: item.completed_at ?? null,
    cancelled_at: item.cancelled_at ?? null,
  };
}

// ---- auth 命令族（docs/23：一次性绑定 token → 本机设备凭据） ----
const auth = program.command('auth').description('CLI 设备认证：login / logout / whoami / status');

async function saveLogin(apiUrl: string, result: CliLoginResult) {
  await saveAuthConfig({
    api_url: apiUrl, device_token: result.device_token, user_code: result.user_code,
    device_name: result.device_name, device_code: result.device_code, session_code: result.session_code,
    session_expires_at: result.session_expires_at, access_expires_at: result.access_expires_at, refresh_token: result.refresh_token,
  });
}

auth
  .command('login')
  .description('通过浏览器授权本机（也兼容一次性 bind token）')
  .requiredOption('--api <url>', 'core-api URL')
  .option('--token <bind-token>', '一次性 bind token；省略时使用浏览器授权')
  .option('--name <device-name>', '设备名称', hostname())
  .option('--no-browser', '不自动打开浏览器，输出地址后等待手工授权')
  .option('--web <url>', '平台 Web 地址（API 与 Web 不同源时指定）')
  .action(async (opts: { api: string; token?: string; name: string; browser: boolean; web?: string }) => {
    try {
      const apiUrl = normalizeApiUrl(opts.api);
      const identity = readOrCreateDeviceIdentity(apiUrl);
      await identifyExistingCliDevice(apiUrl, identity);
      const client = createApiClient({ baseUrl: apiUrl, skipAuth: true, redirect: 'error' });
      const result = opts.token
        ? await client.login({ bind_token: opts.token, device_name: opts.name, device_identity: identity, renewable_session: secureDeviceRenewalEndpoint(apiUrl) })
        : await loginThroughBrowser({ api: apiUrl, name: opts.name, identity, noBrowser: !opts.browser, web: opts.web });
      if (!result.ok) {
        printResult(result);
        process.exitCode = 1;
        return;
      }
      await saveLogin(apiUrl, result.data);
      printResult({ ok: true, data: { device_code: result.data.device_code, user_code: result.data.user_code, device_name: result.data.device_name, auth_file: authFilePath() } });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

auth
  .command('logout')
  .description('结束当前登录会话，保留本机安装身份')
  .action(async () => {
    try {
      const config = requireProfileForAccountChange();
      const device = localDeviceSession(config.api_url, config);
      let result;
      try {
        const token = await device.token();
        result = await createApiClient({ baseUrl: config.api_url, deviceToken: token }).logout();
      } catch (error) { result = failResult(error); }
      if (result.ok || ['unauthorized', 'auth_reauthentication_required'].includes(result.error.code)) await clearCurrentAuthConfig(config);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

auth
  .command('login-password')
  .description('使用 account + password 登录并保存设备凭据（初始密码用户登录后需立即 auth passwd）')
  .requiredOption('--api <url>', 'core-api URL')
  .requiredOption('--account <account>', '登录账号')
  .requiredOption('--password <password>', '当前密码（初始密码或永久密码）')
  .option('--name <device-name>', '设备名称', hostname())
  .option('--new-password <password>', '登录后立即设置的新密码（初始密码用户推荐使用）')
  .action(async (opts: { api: string; account: string; password: string; name: string; newPassword?: string }) => {
    try {
      const apiUrl = normalizeApiUrl(opts.api);
      const identity = readOrCreateDeviceIdentity(apiUrl);
      await identifyExistingCliDevice(apiUrl, identity);
      const client = createApiClient({ baseUrl: apiUrl, skipAuth: true, redirect: 'error' });
      const login = await client.passwordLogin({ account: opts.account, password: opts.password, device_name: opts.name, device_identity: identity,
        renewable_session: secureDeviceRenewalEndpoint(apiUrl) });
      if (!login.ok) {
        printResult(login);
        process.exitCode = 1;
        return;
      }
      await saveLogin(apiUrl, login.data);

      // 初始密码用户：服务端会以 password_change_required 拦截业务请求。
      // 提供 --new-password 时当场完成改密，一步进入可用状态。
      // 改密必须携带刚获取的 Bearer 设备 token（skipAuth client 会被 401 拒绝）。
      let changed: { revoked_devices?: number } | undefined;
      if (opts.newPassword) {
        const authedClient = createApiClient({ baseUrl: apiUrl, deviceToken: login.data.device_token, redirect: 'error' });
        const change = await authedClient.changePassword({
          new_password: opts.newPassword,
          current_password: opts.password,
        });
        if (!change.ok) {
          printResult(change);
          process.exitCode = 1;
          return;
        }
        changed = { revoked_devices: change.data.revoked_devices };
      }
      const whoami = await createApiClient({ baseUrl: apiUrl, deviceToken: login.data.device_token, redirect: 'error' }).whoami();
      printResult({
        ok: true as const,
        data: {
          user_code: login.data.user_code,
          device_code: login.data.device_code,
          device_name: login.data.device_name,
          must_change_password: whoami.ok ? whoami.data.must_change_password : null,
          ...(changed ? { password_changed: true, revoked_devices: changed.revoked_devices } : {}),
          hint: whoami.ok && whoami.data.must_change_password && !opts.newPassword
            ? '当前为初始密码，请执行 tsp auth passwd 设置新密码'
            : undefined,
          auth_file: authFilePath(),
        },
      });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

auth
  .command('passwd')
  .description('修改当前账号密码（首次改密填管理员发放的初始密码；改密后其他设备将被吊销）')
  .requiredOption('--current <password>', '当前密码（初始密码或现有永久密码）')
  .requiredOption('--new <password>', '新密码（8 到 128 个字符）')
  .action(async (opts: { current: string; new: string }) => {
    try {
      const config = requireProfileForAccountChange();
      const token = await localDeviceSession(config.api_url, config).token();
      const client = createApiClient({ baseUrl: config.api_url, deviceToken: token });
      const result = await client.changePassword({
        new_password: opts.new,
        current_password: opts.current,
      });
      if (result.ok) {
        printResult({ ok: true as const, data: { user_code: result.data.user_code, revoked_devices: result.data.revoked_devices } });
      } else {
        printResult(result);
        process.exitCode = 1;
      }
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

auth
  .command('whoami')
  .description('使用本机设备 token 查询当前用户')
  .action(async () => {
    try {
      const config = readAuthConfig();
      if (!config && !configuredDeviceToken()) throw new DomainError('auth_not_logged_in', '本机尚未登录。' + deviceLoginHelp);
      const result = await createApiClient({ baseUrl: normalizeApiUrl(requireAuthApiUrl()) }).whoami();
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

auth
  .command('status')
  .description('检查当前平台、设备授权来源及续期状态')
  .action(async () => {
    try {
      const apiUrl = normalizeApiUrl(requireAuthApiUrl());
      const credentialSource = configuredDeviceTokenSource();
      const result = await createApiClient({ baseUrl: apiUrl }).whoami();
      const config = readAuthConfig();
      const activeProfile = credentialSource === 'device_profile' && config?.api_url === apiUrl ? config : null;
      const status = {
        api_url: apiUrl, credential_source: credentialSource, renewable: Boolean(activeProfile?.refresh_token),
        access_expires_at: activeProfile?.access_expires_at ?? null, session_expires_at: activeProfile?.session_expires_at ?? null,
        last_refreshed_at: activeProfile?.last_refreshed_at ?? null,
      };
      printResult(result.ok ? { ok: true, data: { ...status, ...result.data } }
        : { ok: false, error: { ...result.error, details: status } });
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

// ---- project 命令族（bootstrap：初始化项目容器） ----
const project = program.command('project').description('项目操作：create / list / home / members / bind / current');
const repository = program.command('repository').alias('repo').description('项目代码仓库：list / clone / attach / status');

project
  .command('init')
  .description('创建项目容器（编码由服务端生成；建议使用 project create）')
  .requiredOption('--name <name>', '项目名')
  .requiredOption('--team <team_code>', '所属团队编码')
  .option('--policy <mode>', 'private / team_read / team_write；默认团队可读', 'team_read')
  .action(async (opts: { name: string; team: string; policy: string }) => {
    try {
      const result = await requireApiClient().createProject({ team_code: opts.team, name: opts.name, member_policy: opts.policy });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

// ---- task 命令族 ----
const task = program.command('task').description('查看任务并处理分派、执行、取消、验收与关闭');

task
  .command('list')
  .description('列出任务（默认按当前有效身份过滤并输出精简摘要；docs/22 Agent 找活）')
  .option('--project <project_code>', '按项目编码过滤任务')
  .option('--requirement <requirement_code>', '只看关联该需求的任务，含次要需求。默认只看分给我的任务，用 --all 查看全部。')
  .option('--assigned-to <principal|me>', '按执行人编码筛选，me 表示当前账号')
  .option('--all', '查看有权访问的全部任务，不按执行人筛选')
  .option('--status <status>', '按状态过滤')
  .option('--limit <count>', '返回条数上限（1–500）')
  .option('--offset <count>', '分页偏移量（>= 0）')
  .option('--verbose', '返回完整任务正文（含 brief 与 acceptance 全文）')
  .action(async (opts: { project?: string; requirement?: string; assignedTo?: string; all?: boolean; status?: string; limit?: string; offset?: string; verbose?: boolean }) => {
    try {
      if (opts.status) {
        const parsed = parseEnum(TaskStatusSchema, opts.status);
        if (!parsed) {
          throw new DomainError('invalid_status', `非法状态：${opts.status}`, { valid: TaskStatusSchema.options });
        }
      }
      const limit = opts.limit !== undefined ? parseIntOption(opts.limit, '--limit', 1, 500) : undefined;
      const offset = opts.offset !== undefined ? parseIntOption(opts.offset, '--offset', 0, 2147483647) : undefined;
      const api = requireApiClient();
      const requirement = opts.requirement?.trim();
      if (requirement !== undefined && !PublicCodeSchema.safeParse(requirement).success) {
        throw new DomainError('validation_failed', '请使用 --requirement 指定需求编码。');
      }
      const projectCode = requirement ? await resolveProjectCode(opts.project) : opts.project?.trim();
      const assigned = opts.all ? undefined : opts.assignedTo || 'me';
      const query = [
        projectCode ? `project_code=${encodeURIComponent(projectCode)}` : '',
        requirement ? `requirement_code=${encodeURIComponent(requirement)}` : '',
        opts.status ? `status=${encodeURIComponent(opts.status)}` : '',
        assigned ? `assignee_principal_code=${encodeURIComponent(assigned)}` : '',
        limit !== undefined ? `limit=${limit}` : '',
        offset !== undefined ? `offset=${offset}` : '',
      ].filter(Boolean).join('&');
      const result = await api.listTasks(query ? `?${query}` : '', { singlePage: limit !== undefined });
      if (result.ok && !opts.verbose) {
        printResult({ ...result, data: result.data.map(compactTaskSummary) });
      } else {
        printResult(result);
      }
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

task
  .command('assign')
  .description('项目负责人或管理员分派、改派任务。分派后不会自动领取。')
  .argument('<task_code>')
  .requiredOption('--assignee <user_code>', '有项目写权限的执行人编码')
  .option('--base-snapshot <version>', 'tsp task workflow 返回的任务快照，省略时查询当前快照')
  .action(async (taskId: string, opts: { assignee: string; baseSnapshot?: string }) => {
    try {
      const api = requireApiClient();
      const result = await api.assignTask(taskId, {
        assignee_principal_code: opts.assignee,
        base_snapshot: await resolveTaskSnapshot(api, taskId, opts.baseSnapshot),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });


async function resolveProjectCode(explicit?: string): Promise<string> {
  if (explicit?.trim()) return explicit.trim();
  const { identifyBoundProject } = await import('./project-binding.js');
  const current = identifyBoundProject(process.cwd());
  if (current?.binding.project_code) return current.binding.project_code;
  throw new DomainError('project_code_required', '请使用 --project 指定项目编码，或先执行 tsp project bind');
}


// Only an explicit business rejection proves this fresh checkout is safe to recycle.
// A missing, partial or unrecognized reply can arrive after the database commit.
const claimRejections = new Set([
  'claim_not_assigned', 'claim_assignee_mismatch', 'claim_profile_mismatch', 'claim_run_conflict',
  'claim_dependencies_unsatisfied', 'dependency_missing', 'base_snapshot_mismatch', 'concurrent_modification',
  'task_review_assigned', 'task_review_self', 'task_review_submission_missing', 'task_handover_pending',
  'task_not_found', 'user_not_found', 'project_forbidden', 'project_archived', 'feature_not_found',
  'run_code_exists', 'workspace_code_exists', 'unauthorized', 'invalid_profile',
]);

async function runClaim(taskCode: string, profileRaw: string, target: { repo: string } | { workspace: string }) {
  const profile = parseEnum(ProfileSchema, profileRaw);
  if (!profile) {
    throw new DomainError('invalid_profile', `非法 Profile：${profileRaw}`, { valid: ProfileSchema.options });
  }
  const runCode = createPublicCode();
  const workspaceCode = createPublicCode();
  const shared = 'workspace' in target;
  const workspaceRoot = shared ? path.resolve(target.workspace) : path.resolve(configuredWorkspacesDir() || '.worktrees', runCode);
  const gitBase = repoHead(shared ? workspaceRoot : target.repo);
  const checkAttachment = shared ? createAttachmentCheck(workspaceRoot, runCode, requireAuthApiUrl(), gitBase, repoHead) : undefined;
  const api = requireApiClient();
  const current = unwrapApiResult(await api.getTask(taskCode));
  const projectCode = typeof current.project_code === 'string' && current.project_code
    ? current.project_code
    : typeof current.project_id === 'string' && current.project_id ? current.project_id : null;
  if (!projectCode) {
    throw new DomainError('task_project_not_found', `任务 ${taskCode} 未关联有效项目，无法构建执行上下文`);
  }
  checkAttachment?.(projectCode);
  const materials = await loadTaskMaterials(api, current, projectCode);
  const baseSnapshot = typeof current.base_snapshot === 'number' ? current.base_snapshot : 0;
  const identity = { task_code: taskCode, run_code: runCode, workspace_code: workspaceCode, workspace_path: workspaceRoot };
  // Project materials can take time to download. Recheck before committing the claim.
  checkAttachment?.(projectCode);
  if (!shared) {
    createWorkspace({
      repoPath: target.repo,
      workspaceRoot,
      baseCommit: gitBase,
      meta: {
        project_code: projectCode,
        feature_code: String(current.feature_code ?? current.feature_id ?? ''),
        task_code: taskCode,
        run_code: runCode,
        workspace_code: workspaceCode,
        agent_profile: profile,
        project_snapshot: baseSnapshot,
        git_base: gitBase,
      },
    });
  }
  const result = await api.claimTask(taskCode, {
    profile, base_snapshot: baseSnapshot, workspace_path: workspaceRoot, git_base: gitBase, run_code: runCode, workspace_code: workspaceCode,
  }).catch(() => undefined);
  if (result && !result.ok && claimRejections.has(result.error?.code)) {
    if (!shared) {
      try {
        cleanupWorkspace({ workspaceRoot, recycleDir: path.join(workspaceRoot, '..', '.recycle'), isReferenced: () => false });
      } catch {
        // Preserve the original platform rejection if local recycling fails.
      }
    }
    unwrapApiResult(result);
  }

  const reply = result?.ok ? result.data : undefined;
  const canonicalTask = current.task_code ?? current.code ?? taskCode;
  let verification = reply?.verification_run === true;
  const recovered = !reply || reply.run_code !== runCode || reply.workspace_code !== workspaceCode
    || verification !== (profile === 'verifier' && current.status === 'submitted')
    || (reply.task_code !== undefined && reply.task_code !== canonicalTask)
    || reply.status !== (verification ? 'submitted' : 'running');
  const actor = configuredPrincipalCode() || (configuredDeviceToken() ? '' : principalCode());
  if (recovered) {
    // One read only. Never retry the write, launch a command or recycle a workspace on an ambiguous outcome.
    const response = await api.getTask(taskCode).catch(() => undefined);
    const latest = response?.ok ? response.data : undefined;
    verification = profile === 'verifier' && current.status === 'submitted' && latest?.status === 'submitted';
    const snapshot = baseSnapshot + (verification ? 0 : 1);
    const matching = latest?.task_code === canonicalTask && latest.project_code === projectCode
      && latest.feature_code === current.feature_code && latest.execution_epoch === current.execution_epoch
      && latest.status === (verification ? 'submitted' : 'running') && latest.base_snapshot === snapshot
      && Array.isArray(latest.runs) && latest.runs.some(run => run?.run_code === runCode && run.workspace_code === workspaceCode
        && run.status === 'active' && run.profile === profile && run.base_snapshot === snapshot
        && run.workspace_path === workspaceRoot && run.git_base === gitBase && (!actor || run.principal_code === actor));
    if (!matching) {
      throw new DomainError('claim_outcome_unknown',
        `暂时无法确认领取结果，已保留工作区。请运行 tsp task status ${taskCode}，核对执行记录和工作区编码，确认前不要重新领取或清理工作区。`,
        { ...identity, cause: result && !result.ok ? result.error?.code : 'claim_receipt_invalid' });
    }
  }

  const status = verification ? 'submitted' : 'running';
  try {
    const task = { ...current, status, verification_run: verification } as RemoteTaskShape;
    const input = { workspaceRoot, runCode, principalCode: actor };
    const pack = checkAttachment
      ? publishAttachedContext(task, input, materials, await readRunSkillManifest(api, runCode, projectCode), () => checkAttachment(projectCode))
      : renderContextPackFromTask(task, { ...input, skillContext: await prepareRunSkillContext(api, workspaceRoot, runCode) },
        materials.projectDocument, materials.requirements, materials.handoff);
    return {
      task_code: taskCode,
      project_code: projectCode,
      run_code: runCode,
      workspace_code: workspaceCode,
      workspace_root: workspaceRoot,
      status,
      verification_run: verification,
      ...(pack.verificationCommand ? { verification_command: pack.verificationCommand } : {}),
      ...(recovered ? { recovered: true } : {}),
      ...(shared ? { execution_mode: 'external_shared', shared_workspace: true } : {}),
      pack: pack.briefPath,
      project_document: pack.projectDocumentPath,
      requirements_index: pack.requirementsIndexPath,
      requirement_document: pack.requirementDocumentPath,
      design_index: pack.designIndexPath,
      design_prototypes: pack.designPrototypePaths,
      design_notes: pack.designNotesPaths,
      handoff_index: pack.handoffIndexPath,
      handoff_documents: pack.handoffDocumentPaths,
      skills_index: pack.skillsIndexPath,
    };
  } catch (error) {
    const cause = error instanceof DomainError ? error.code : 'context_write_failed';
    const problem = shared && cause === 'project_binding_conflict' ? '目标工作区的项目绑定或平台已改变'
      : cause === 'task_attachment_workspace_mismatch' ? '工作目录已移动或更换'
      : cause === 'task_attachment_git_mismatch' || cause === 'repo_head_unavailable' ? '工作目录的 Git 提交已变化或无法读取'
      : cause === 'task_attachment_exists' ? '运行目录已存在，已保留原文件'
      : shared && cause === 'skill_manifest_invalid' ? '运行技能清单校验失败' : undefined;
    const message = problem
      ? `已领取任务。${problem}，已停止写入。请用 tsp task status ${taskCode} 核对原执行记录，不要重复领取。`
      : `已领取任务并保留工作区。请用 tsp task status ${taskCode} 核对执行记录，检查技能授权与本机文件后恢复。`;
    const recoveryTask = PublicCodeSchema.safeParse(canonicalTask);
    const recovery = shared && recoveryTask.success && cause !== 'task_attachment_exists'
      ? ` 若本机执行目录尚未生成，排除问题并确认原工作目录后，在其中运行 tsp task recover ${recoveryTask.data} --run-code ${runCode} --workspace .` : '';
    throw new DomainError('claim_context_failed', message + recovery, { ...identity, cause });
  }
}


const claimHelp = '\n领取后先读 brief.md。verification_run 为 true 时独立复测，用 tsp task verify 提交验收结论，其余执行用 tsp task submit 提交产物。'
  + '\n连接中断后会按原编码回查一次。结果仍不明确时请用 tsp task status <task_code> 核对记录，确认前保留工作区并避免重复领取。';

task
  .command('claim')
  .description('领取任务并创建 Git 工作树。已分派的任务由指定执行人领取，已提交的任务可用 verifier 角色单独领取验证。')
  .argument('<task_code>')
  .requiredOption('--profile <profile>', 'planner / builder / verifier')
  .requiredOption('--repo <path>', '主仓库路径（worktree 基线来源）')
  .addHelpText('after', claimHelp)
  .action(async (taskCode: string, opts: { profile: string; repo: string }) => {
    try {
      printResult({ ok: true, data: await runClaim(taskCode, opts.profile, { repo: opts.repo }) });
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

task
  .command('attach')
  .description('把外部编排器已启动的 Agent 绑定到平台 Run；共享目录不创建 worktree')
  .argument('<task_code>')
  .requiredOption('--profile <profile>', 'planner / builder / verifier')
  .option('--workspace <path>', '外部 Agent 正在使用的 Git 工作目录。已有绑定须与任务项目和平台一致', '.')
  .addHelpText('after', claimHelp)
  .action(async (taskCode: string, opts: { profile: string; workspace: string }) => {
    try {
      printResult({ ok: true, data: await runClaim(taskCode, opts.profile, { workspace: opts.workspace }) });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

task
  .command('recover <task_code>')
  .description('补回 task attach 已领取但未在本机生成的执行资料，保留已有目录，不重新领取或执行命令')
  .requiredOption('--run-code <run_code>', '原执行记录的公开编码')
  .requiredOption('--workspace <path>', '已核对平台和项目绑定的原 Git 工作目录')
  .addHelpText('after', '\n请先用 tsp auth status 和 tsp task status <task_code> 确认账号及执行记录。恢复成功后阅读 pack 指向的 brief.md。')
  .action(async (taskCode: string, opts: { runCode: string; workspace: string }) => {
    try {
      printResult({ ok: true, data: await recoverTaskContext(taskCode, opts, repoHead) });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

// ---- run：一条命令启动 Agent 执行循环（TASK-110：claim → 执行器 → 收尾检查） ----
task
  .command('run')
  .description('领取任务并在工作树执行命令，结束后提示提交产物或验收结论。提交和验收都需要显式操作。')
  .argument('<task_code>')
  .requiredOption('--profile <profile>', 'planner / builder / verifier')
  .requiredOption('--repo <path>', '主仓库路径（worktree 基线来源）')
  .requiredOption('--command <cmd>', '执行命令（在 Run 工作区的 repo/ 内运行，如 codex exec ...）')
  .option('--print-result', '执行完成后打印收尾检查报告（默认输出到 stdout 最后一段）')
  .addHelpText('after', claimHelp)
  .action(async (taskCode: string, opts: { profile: string; repo: string; command: string }) => {
    try {
      const outcome = await runClaim(taskCode, opts.profile, { repo: opts.repo });
      const repoDir = path.join(outcome.workspace_root, 'repo');
      const childEnv = {
        ...process.env,
        TSP_TASK_CODE: taskCode,
        TSP_VERIFICATION_RUN: outcome.verification_run ? '1' : '0',
        TSP_RUN_CODE: outcome.run_code,
        TSP_PROJECT_CODE: outcome.project_code,
        TSP_WORKSPACE_ROOT: outcome.workspace_root,
        TSP_BRIEF_PATH: outcome.pack,
        TSP_PROJECT_DOCUMENT_PATH: outcome.project_document,
        TSP_REQUIREMENTS_INDEX_PATH: outcome.requirements_index,
        TSP_DESIGN_INDEX_PATH: outcome.design_index,
        TSP_DESIGN_PROTOTYPE_PATHS: JSON.stringify(outcome.design_prototypes),
        TSP_DESIGN_NOTES_PATHS: JSON.stringify(outcome.design_notes),
        TSP_HANDOFF_INDEX_PATH: outcome.handoff_index,
        TSP_SKILLS_INDEX_PATH: outcome.skills_index,
        TSP_HANDOFF_DOCUMENT_PATHS: JSON.stringify(outcome.handoff_documents),
        TSP_REQUIREMENT_DOCUMENT_PATH: outcome.requirement_document ?? '',
      };
      // 执行器（codex / 脚本 / 任意命令）在 Run 工作区内运行
      const child = spawn(opts.command, {
        cwd: repoDir,
        env: childEnv,
        shell: true,
        stdio: 'inherit',
      });
      await new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new DomainError('executor_failed', `执行命令退出码 ${code}`, { command: opts.command, task_code: taskCode, run_code: outcome.run_code, workspace_code: outcome.workspace_code, workspace_path: outcome.workspace_root }));
        });
      });
      const git = spawnSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
      const dirtyFiles = git.stdout.trim().split(/\r?\n/).filter(Boolean);
      const { status: task_status, pack: brief, ...context } = outcome;
      printResult({
        ok: true,
        data: {
          ...context, task_status, brief,
          executor: { command: opts.command, exit_code: 0 },
          wrap_up: {
            dirty_files: dirtyFiles,
            dirty_count: dirtyFiles.length,
            next: outcome.verification_run ? [
              outcome.verification_command ? `逐项复测全部通过后提交验收结论：${outcome.verification_command}` : '用 --acceptance-refs-file 传入已复测编号的 JSON 数组文件，运行 tsp task verify --help 查看完整参数。',
              '请保留待验成果。发现问题填 fail，无法确认填 inconclusive，用 --evidence-summary 说明原因。',
            ] : [
              `提交产物：tsp task submit ${taskCode} --run-code ${outcome.run_code} --artifact-kind commit --artifact-uri git:<commit> --artifact-hash <hash> --evidence-type self_test --evidence-result pass --acceptance-refs <ids>`,
              '提交前请核对 brief.md 中的验收标准，并确认自测通过。编号含逗号或列表较长时可用 --acceptance-refs-file 指定 JSON 数组文件。',
            ],
          },
        },
      });
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

task
  .command('status')
  .description('查看任务状态与派生视图（TSP_API_URL 时读服务端）')
  .argument('<task_code>')
  .action(async (taskId: string) => {
    try {
      const result = await requireApiClient().getTask(taskId);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

type AcceptanceRefOptions = { acceptanceRefs?: string; acceptanceRefsJson?: string; acceptanceRefsFile?: string };

function taskEvidenceCommand(name: 'submit' | 'verify' | 'supplement' | 'review-finish') {
  return task.command(name)
    .option('--acceptance-refs <ids>', '用英文逗号分隔验收项编号，如 AC-1,AC-2')
    .option('--acceptance-refs-json <json>', '编号含逗号时传 JSON 字符串数组，如 ["A,B","AC-2"]')
    .option('--acceptance-refs-file <path>', '从 UTF-8 文件读取编号 JSON 数组，适合长列表')
    .addHelpText('after', '三种验收项参数只用一种。' + (name === 'review-finish' ? '要求补证时可以省略。' : ''));
}

function taskAcceptanceRefs(opts: AcceptanceRefOptions, optional = false) {
  const { acceptanceRefs: csv, acceptanceRefsJson: json, acceptanceRefsFile: file } = opts;
  const count = [csv, json, file].filter(input => input !== undefined).length;
  if (!count && optional) return [];
  if (!count) throw new DomainError('acceptance_refs_required', '请提供验收项编号。');
  if (count > 1) throw new DomainError('validation_failed', '请只用一种方式提供验收项编号。');
  const raw = file === undefined ? json : readTextInputFile(file, TASK_ACCEPTANCE_MAX_BYTES);
  let refs: unknown;
  try {
    refs = raw === undefined ? csv?.split(',') : JSON.parse(raw);
  } catch {
    throw new DomainError('validation_failed', '验收项编号需要合法的 JSON 字符串数组。');
  }
  const result = TaskAcceptanceRefsSchema.safeParse(refs);
  if (!result.success || (!optional && !result.data.length)) {
    throw new DomainError('validation_failed', '请提供有效的验收项编号，每个编号都应为非空字符串。');
  }
  return result.data;
}

taskEvidenceCommand('submit')
  .description('提交产物与自测证据（running → self_tested → submitted，两段转换）')
  .argument('<task_code>')
  .requiredOption('--run-code <run_code>', 'Run 编码')
  .requiredOption('--artifact-kind <kind>', 'commit / document / report / other')
  .requiredOption('--artifact-uri <uri>', '产物引用（如 git:<commit>）')
  .requiredOption('--artifact-hash <hash>', '产物内容哈希')
  .requiredOption('--evidence-type <type>', 'self_test / verifier_review / deployment / manual')
  .requiredOption('--evidence-result <result>', 'pass / fail / inconclusive')
  .option('--evidence-command <cmd>', '自测命令')
  .option('--evidence-summary <text>', '自测摘要')
  .action(
    async (
      taskId: string,
      opts: AcceptanceRefOptions & {
        runCode: string; artifactKind: string; artifactUri: string; artifactHash: string;
        evidenceType: string; evidenceResult: string;
        evidenceCommand?: string; evidenceSummary?: string;
      },
    ) => {
      try {
        const artifactKind = parseEnum(ArtifactKindSchema, opts.artifactKind);
        if (!artifactKind) throw new DomainError('invalid_artifact_kind', `非法产物类型：${opts.artifactKind}`);
        const evidenceType = parseEnum(EvidenceTypeSchema, opts.evidenceType);
        if (!evidenceType) throw new DomainError('invalid_evidence_type', `非法证据类型：${opts.evidenceType}`);
        const evidenceResult = parseEnum(EvidenceResultSchema, opts.evidenceResult);
        if (!evidenceResult) throw new DomainError('invalid_evidence_result', `非法证据结果：${opts.evidenceResult}`);
        const acceptanceRefs = taskAcceptanceRefs(opts);
        const api = requireApiClient();
        const current = unwrapApiResult(await api.getTask(taskId));
        const result = await api.submitTask(taskId, {
          run_code: opts.runCode,
          base_snapshot: typeof current.base_snapshot === 'number' ? current.base_snapshot : 0,
          artifact: { kind: artifactKind, uri: opts.artifactUri, contentHash: opts.artifactHash },
          evidence: {
            type: evidenceType,
            result: evidenceResult,
            acceptanceRefs,
            command: opts.evidenceCommand,
            summary: opts.evidenceSummary,
          },
        });
        printResult(result);
        if (!result.ok) process.exitCode = 1;
      } catch (e) {
        printResult(failResult(e));
        process.exitCode = 1;
      }
    },
  );

// ---- task create / verify / close / history（docs/02/11 闭环：拆分、验收、交付确认） ----
task
  .command('create')
  .description('创建任务草稿（draft）。ad-hoc 临时任务需要项目写权限，其他来源需要项目负责人或管理员。')
  .requiredOption('--feature <feature_code>', '所属 Feature 编码')
  .requiredOption('--title <title>', '任务标题')
  .requiredOption('--profile <profile>', 'planner / builder / verifier')
  .requiredOption('--source <source>', 'requirement / defect-fix / ad-hoc / integration')
  .option('--acceptance <json>', '验收标准 JSON：[{"id":"AC-1","text":"..."}]，与 --acceptance-file 必选其一')
  .option('--acceptance-file <path>', acceptanceFileHelp)
  .option('--idempotency-key <key>', '防止重复创建的请求键，可用 1 至 128 个英文字母、数字或 . _ : -')
  .option('--brief <markdown>', '完整执行简报（Markdown）')
  .option('--brief-file <path>', '从本地 Markdown 文件读取完整执行简报')
  .option('--requirement <requirement_code>', '关联单条稳定需求条目编码（向下兼容）')
  .option('--requirements <requirement_codes>', '关联多条稳定需求条目编码，逗号分隔')
  .option('--defect <defect_code>', '修复任务所关联的缺陷编码（--source defect-fix）')
  .option('--expected-round <round_code|first>', roundHelp)
  .option('--baseline <baseline_code>', '按指定冻结需求基线创建任务（仅项目负责人或管理员）')
  .option('--depends-on <codes>', '依赖任务编码，逗号分隔')
  .option('--validation-seams <json>', '验证接缝 JSON 数组')
  .option('--scope <json>', '范围 JSON：{"writable_paths":[...]}')
  .addHelpText('after', `
创建草稿示例（Bash，替换功能编码和请求键）
  tsp task create --feature FEATURE_CODE --title "导入订单" --profile builder --source ad-hoc --acceptance '[{"id":"AC-1","text":"重复导入不会新增订单"}]' --idempotency-key orders:import-42

若未收到结果，重试时请使用同一账号、同一请求键和相同内容。
修改内容或另建任务请换用新的请求键。省略请求键时，重复执行可能创建多条任务。`)
  .action(
    async (
      opts: { feature: string; title: string; profile: string; source: string; acceptance?: string; acceptanceFile?: string; idempotencyKey?: string;
        brief?: string; briefFile?: string; requirement?: string; requirements?: string; defect?: string; expectedRound?: string;
        baseline?: string; dependsOn?: string; validationSeams?: string; scope?: string },
    ) => {
      try {
        if (opts.brief && opts.briefFile) {
          throw new DomainError('task_brief_conflict', '--brief 与 --brief-file 不能同时使用');
        }
        if (opts.idempotencyKey !== undefined && !/^[a-zA-Z0-9._:-]{1,128}$/u.test(opts.idempotencyKey)) {
          throw new DomainError('validation_failed', '--idempotency-key 只能使用 1 至 128 个英文字母、数字或 . _ : -');
        }
        if (!opts.title.trim()) throw new DomainError('task_title_required', '任务标题不能为空。');
        const profile = parseEnum(ProfileSchema, opts.profile);
        if (!profile) throw new DomainError('invalid_profile', `非法 Profile：${opts.profile}`);
        const source = parseEnum(TaskSourceSchema, opts.source);
        if (!source) throw new DomainError('invalid_source', `非法来源：${opts.source}`);
        if (opts.expectedRound !== undefined && source !== 'defect-fix') {
          throw new DomainError('validation_failed', '仅 --source defect-fix 可使用 --expected-round。');
        }
        const expectedRound = parseExpectedRound(opts.expectedRound);
        const acceptance = await taskAcceptance(opts);
        if (!acceptance) throw new DomainError('acceptance_required', '请用 --acceptance 或 --acceptance-file 提供至少一条验收标准。');
        const requirementCodes = opts.requirements !== undefined
          ? opts.requirements.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
          : undefined;
        const api = requireApiClient();
        const result = await api.createTask({
          feature_code: opts.feature,
          idempotency_key: opts.idempotencyKey,
          title: opts.title,
          brief: opts.briefFile ? readTextInputFile(opts.briefFile) : opts.brief,
          profile,
          source,
          requirement_code: opts.requirement,
          requirement_codes: requirementCodes,
          defect_code: opts.defect,
          expected_round_code: expectedRound,
          baseline_code: opts.baseline,
          acceptance,
          depends_on_codes: opts.dependsOn ? opts.dependsOn.split(',').map((s) => s.trim()) : undefined,
          validation_seams: opts.validationSeams ? JSON.parse(opts.validationSeams) : undefined,
          scope: opts.scope ? JSON.parse(opts.scope) : undefined,
        });
        printResult(result);
        if (!result.ok) process.exitCode = 1;
        else await notifyCliUpdate();
      } catch (e) {
        printResult(failResult(e));
        process.exitCode = 1;
      }
    },
  );

task
  .command('update')
  .description('项目负责人或管理员在执行前修改任务契约，适用于 draft、ready 和 assigned。')
  .argument('<task_code>')
  .option('--base-snapshot <version>', 'tsp task workflow 返回的任务快照，省略时查询当前快照')
  .option('--title <title>', '任务标题')
  .option('--brief <markdown>', '完整执行简报（Markdown）')
  .option('--brief-file <path>', '从本地 Markdown 文件读取完整执行简报')
  .option('--acceptance <json>', '验收标准 JSON 数组')
  .option('--acceptance-file <path>', acceptanceFileHelp)
  .option('--requirements <requirement_codes>', '更新关联的需求条目编码，逗号分隔（传空字符串可清空）')
  .option('--validation-seams <json>', '验证接缝 JSON 数组')
  .option('--scope <json>', '范围 JSON：{"writable_paths":[...]}')
  .action(async (taskCode: string, opts: {
    baseSnapshot?: string;
    title?: string;
    brief?: string;
    briefFile?: string;
    acceptance?: string;
    acceptanceFile?: string;
    requirements?: string;
    validationSeams?: string;
    scope?: string;
  }) => {
    try {
      if (opts.brief && opts.briefFile) {
        throw new DomainError('task_brief_conflict', '--brief 与 --brief-file 不能同时使用');
      }
      if (![opts.title, opts.brief, opts.briefFile, opts.acceptance, opts.acceptanceFile, opts.requirements, opts.validationSeams, opts.scope].some((value) => value !== undefined)) {
        throw new DomainError('task_contract_update_empty', '至少提供一个需要修改的任务契约字段');
      }
      const acceptance = await taskAcceptance(opts);
      const expected = opts.baseSnapshot === undefined ? undefined : taskWorkflowSnapshot(opts.baseSnapshot);
      const api = requireApiClient();
      const current = unwrapApiResult(await api.getTask(taskCode));
      if (expected !== undefined && current.base_snapshot !== expected) {
        throw new DomainError('base_snapshot_mismatch', '任务已更新，请用 tsp task status 和 tsp task workflow 核对最新内容后再修改');
      }
      const requirementCodes = opts.requirements !== undefined
        ? opts.requirements.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
        : undefined;
      const result = await api.updateTaskContract(taskCode, {
        base_snapshot: expected ?? (typeof current.base_snapshot === 'number' ? current.base_snapshot : 0),
        title: opts.title ?? String(current.title ?? ''),
        brief: opts.briefFile ? readTextInputFile(opts.briefFile) : (opts.brief ?? current.brief ?? ''),
        acceptance: acceptance ?? (Array.isArray(current.acceptance) ? current.acceptance : []),
        validation_seams: opts.validationSeams ? parseStringArrayJson(opts.validationSeams) : current.validation_seams,
        scope: opts.scope ? JSON.parse(opts.scope) : current.scope,
        ...(requirementCodes !== undefined ? { requirement_codes: requirementCodes } : {}),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

task
  .command('workflow')
  .description('查看任务当前快照、执行状态、交付版本和验收操作')
  .addHelpText('after', 'delivery.review_status 为 needs_evidence 时，请核对 review_reason、review_report_uri 和 review_acceptance_refs。\n' +
    '用 review_evidence_code 对照本轮记录。原交付复测通过后用 tsp task supplement。若复测失败，请当前验收人核实后退回修改。')
  .argument('<task_code>')
  .action(async (taskCode: string) => {
    const result = await requireApiClient().getTaskWorkflow(taskCode);
    printResult(result);
    if (!result.ok) process.exitCode = 1;
  });

function taskWorkflowSnapshot(value?: string): number {
  const parsed = TaskStartReviewCommandSchema.shape.base_snapshot.safeParse(value && /^\d+$/u.test(value) ? Number(value) : undefined);
  if (!parsed.success) throw new DomainError('base_snapshot_required', '请用 --base-snapshot 提供 task workflow 返回的有效任务快照');
  return parsed.data;
}

async function resolveTaskSnapshot(api: ReturnType<typeof createApiClient>, taskCode: string, expected?: string) {
  if (expected !== undefined) return taskWorkflowSnapshot(expected);
  const current = unwrapApiResult(await api.getTask(taskCode));
  return typeof current.base_snapshot === 'number' ? current.base_snapshot : 0;
}

async function applyTaskWorkflow(taskCode: string, command: unknown) {
  const parsed = TaskWebWorkflowCommandSchema.safeParse(command);
  if (!parsed.success) {
    throw new DomainError('validation_failed', parsed.error.issues.map(issue => `${issue.path.join('.') || 'command'} ${issue.message}`).join('，'));
  }
  const result = await requireApiClient().applyTaskWorkflow(taskCode, parsed.data);
  printResult(result);
  if (!result.ok) process.exitCode = 1;
}

task
  .command('cancel')
  .description('项目负责人或管理员取消任务，已开始执行时使用 --execution')
  .argument('<task_code>')
  .option('--reason <reason>', '取消原因，执行中取消时必填')
  .option('--base-snapshot <version>', 'task workflow 返回的任务快照，执行中取消时必填')
  .option('--execution', '取消任务及其尚未结束的执行')
  .option('--confirm-active', '确认中止可能仍在运行的执行')
  .option('--idempotency-key <key>', '执行中取消的重试幂等键')
  .action(async (taskCode: string, opts: {
    reason?: string; baseSnapshot?: string; execution?: boolean; confirmActive?: boolean; idempotencyKey?: string;
  }) => {
    if (opts.execution) {
      return applyTaskWorkflow(taskCode, {
        action: 'cancel_execution', base_snapshot: taskWorkflowSnapshot(opts.baseSnapshot), reason: opts.reason,
        confirm_active: opts.confirmActive, idempotency_key: opts.idempotencyKey,
      });
    }
    if (opts.confirmActive || opts.idempotencyKey !== undefined) {
      throw new DomainError('validation_failed', '使用 --confirm-active 或 --idempotency-key 时需要 --execution');
    }
    try {
      const api = requireApiClient();
      const result = await api.cancelTask(taskCode, {
        base_snapshot: await resolveTaskSnapshot(api, taskCode, opts.baseSnapshot),
        reason: opts.reason,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

taskEvidenceCommand('supplement')
  .description('按验收人的补证要求为原交付补充自测证据。先用 tsp task workflow 核对当前交付和补证说明。')
  .addHelpText('after', '只提交原交付复测通过的验收项。复测失败或需要更新交付物时，请当前验收人退回修改，再重新提验。')
  .argument('<task_code>')
  .requiredOption('--base-snapshot <version>', 'task workflow 返回的当前任务快照')
  .requiredOption('--submission-code <code>', 'task workflow 返回的原交付编码 delivery.submission_code')
  .requiredOption('--summary <text>', '本轮补充自测的执行过程和实际结果')
  .action((taskCode: string, opts: AcceptanceRefOptions & {
    baseSnapshot: string; submissionCode: string; summary: string;
  }) => applyTaskWorkflow(taskCode, {
    action: 'supplement_evidence', base_snapshot: taskWorkflowSnapshot(opts.baseSnapshot), submission_code: opts.submissionCode,
    summary: opts.summary, acceptance_refs: taskAcceptanceRefs(opts),
  }));

task
  .command('review-assign')
  .description('项目负责人或管理员指派或改派独立验收人。先用 tsp task workflow 核对交付、验收状态和所需确认。')
  .argument('<task_code>')
  .requiredOption('--base-snapshot <version>', 'task workflow 返回的当前任务快照')
  .requiredOption('--reviewer <user_code>', '有项目写权限且非成果作者的成员编码')
  .option('--reason <text>', '改派验收时必填的原因')
  .option('--confirm-active', '确认结束进行中的验收，再改派给新验收人')
  .action((taskCode: string, opts: {
    baseSnapshot: string; reviewer: string; reason?: string; confirmActive?: boolean;
  }) => applyTaskWorkflow(taskCode, {
    action: 'assign_review', base_snapshot: taskWorkflowSnapshot(opts.baseSnapshot), reviewer_principal_code: opts.reviewer,
    reason: opts.reason, confirm_active: opts.confirmActive,
  }));

task
  .command('review-start')
  .description('开始独立人工验收当前提交')
  .argument('<task_code>')
  .requiredOption('--base-snapshot <version>', 'task workflow 返回的当前任务快照')
  .action((taskCode: string, opts: { baseSnapshot: string }) => applyTaskWorkflow(taskCode, {
    action: 'start_review', base_snapshot: taskWorkflowSnapshot(opts.baseSnapshot),
  }));

taskEvidenceCommand('review-finish')
  .description('记录人工验收结论，通过时覆盖全部验收项')
  .addHelpText('after', '先用 tsp task workflow 核对本轮版本。等待补证时，只有 delivery.can_return_review 为 true 的验收人可用 --result return 退回修改，\n' +
    '请指定需返工的验收项并说明原因。通过验收还需 delivery.can_finish_review 为 true。')
  .argument('<task_code>')
  .requiredOption('--base-snapshot <version>', 'task workflow 返回的当前任务快照')
  .requiredOption('--submission-code <code>', 'task workflow 返回的交付编码')
  .requiredOption('--result <result>', 'pass / return / request_evidence')
  .requiredOption('--summary <text>', '验收观察与结论')
  .option('--report-uri <url>', '验收报告的 HTTPS 链接')
  .action((taskCode: string, opts: AcceptanceRefOptions & {
    baseSnapshot: string; submissionCode: string; result: string; summary: string; reportUri?: string;
  }) => applyTaskWorkflow(taskCode, {
    action: 'finish_review', base_snapshot: taskWorkflowSnapshot(opts.baseSnapshot), submission_code: opts.submissionCode,
    result: opts.result, acceptance_refs: taskAcceptanceRefs(opts, true),
    summary: opts.summary, report_uri: opts.reportUri,
  }));

taskEvidenceCommand('verify')
  .description('用本人独立的 verifier 执行记录提交验证证据，不能使用 builder 的执行记录。')
  .argument('<task_code>')
  .requiredOption('--run-code <run_code>', '验证 Run 编码')
  .requiredOption('--evidence-result <result>', 'pass / fail / inconclusive')
  .option('--evidence-command <cmd>', '验证命令')
  .option('--evidence-summary <text>', '验证摘要')
  .action(
    async (
      taskId: string,
      opts: AcceptanceRefOptions & { runCode: string; evidenceResult: string; evidenceCommand?: string; evidenceSummary?: string },
    ) => {
      try {
        const evidenceResult = parseEnum(EvidenceResultSchema, opts.evidenceResult);
        if (!evidenceResult) throw new DomainError('invalid_evidence_result', `非法证据结果：${opts.evidenceResult}`);
        const acceptanceRefs = taskAcceptanceRefs(opts);
        const api = requireApiClient();
        const current = unwrapApiResult(await api.getTask(taskId));
        const result = await api.verifyTask(taskId, {
          run_code: opts.runCode,
          base_snapshot: typeof current.base_snapshot === 'number' ? current.base_snapshot : 0,
          evidence: {
            result: evidenceResult,
            acceptanceRefs,
            command: opts.evidenceCommand,
            summary: opts.evidenceSummary,
          },
        });
        printResult(result);
        if (!result.ok) process.exitCode = 1;
      } catch (e) {
        printResult(failResult(e));
        process.exitCode = 1;
      }
    },
  );

task
  .command('close')
  .description('项目负责人或管理员关闭已验收通过的任务（verified → closed）')
  .argument('<task_code>')
  .option('--base-snapshot <version>', '验收后的任务快照，省略时查询当前快照')
  .action(async (taskId: string, opts: { baseSnapshot?: string }) => {
    try {
      const api = requireApiClient();
      const result = await api.closeTask(taskId, {
        base_snapshot: await resolveTaskSnapshot(api, taskId, opts.baseSnapshot),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

task
  .command('history')
  .description('任务审计流（人读时间线，Agent 读事实）')
  .argument('<task_code>')
  .action(async (taskId: string) => {
    try {
      const result = await requireApiClient().taskHistory(taskId);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

// ---- 项目功能结构与交付计划命令族 ----
const feature = program.command('feature').description('Feature 操作：create / list / show / update');

feature
  .command('create')
  .description('项目负责人或管理员创建功能，编码由服务端生成')
  .requiredOption('--title <title>', '标题')
  .option('--project <project_code>', '所属项目编码；默认从当前目录绑定推断')
  .option('--goal <text>', '目标')
  .option('--module <module_code>', '所属功能模块编码')
  .option('--milestone <milestone_code>', '目标里程碑编码')
  .option('--start-date <date>', 'Feature 开始日期 YYYY-MM-DD；必须在里程碑窗口内')
  .option('--end-date <date>', 'Feature 结束日期 YYYY-MM-DD；必须在里程碑窗口内')
  .action(async (opts: { title: string; project?: string; goal?: string; module?: string; milestone?: string; startDate?: string; endDate?: string }) => {
    try {
      const result = await requireApiClient().createFeature({
        project_code: await resolveProjectCode(opts.project),
        title: opts.title,
        goal: opts.goal,
        module_code: opts.module,
        milestone_code: opts.milestone,
        start_date: opts.startDate,
        end_date: opts.endDate,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

feature
  .command('list')
  .description('列出项目 Feature（名称为主，编码用于后续命令）')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .action(async (opts: { project?: string }) => {
    try {
      const result = await requireApiClient().listFeatures(await resolveProjectCode(opts.project));
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

feature
  .command('show')
  .description('查看 Feature 及其模块和目标里程碑')
  .argument('<feature_code>')
  .action(async (featureCode: string) => {
    try {
      const result = await requireApiClient().getFeature(featureCode);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

feature
  .command('update')
  .description('项目负责人或管理员编辑功能、目标里程碑及里程碑窗口内的独立排期')
  .argument('<feature_code>')
  .option('--title <title>', '标题')
  .option('--goal <text>', '目标')
  .option('--module <module_code>', '所属功能模块编码')
  .option('--milestone <milestone_code>', '目标里程碑编码')
  .option('--start-date <date>', 'Feature 开始日期 YYYY-MM-DD')
  .option('--end-date <date>', 'Feature 结束日期 YYYY-MM-DD')
  .option('--clear-start-date', '清空开始日期；应与 --clear-end-date 一起使用')
  .option('--clear-end-date', '清空结束日期；应与 --clear-start-date 一起使用')
  .option('--status <status>', 'active / delivered / archived')
  .action(async (featureCode: string, opts: { title?: string; goal?: string; module?: string; milestone?: string; startDate?: string; endDate?: string; clearStartDate?: boolean; clearEndDate?: boolean; status?: string }) => {
    try {
      const result = await requireApiClient().updateFeature(featureCode, {
        title: opts.title,
        goal: opts.goal,
        module_code: opts.module,
        milestone_code: opts.milestone,
        start_date: opts.clearStartDate ? null : opts.startDate,
        end_date: opts.clearEndDate ? null : opts.endDate,
        status: opts.status,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

const projectModule = program.command('module').description('项目功能模块：create / list / update');

projectModule
  .command('list')
  .description('列出项目功能模块')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .action(async (opts: { project?: string }) => {
    try {
      const result = await requireApiClient().listModules(await resolveProjectCode(opts.project));
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

projectModule
  .command('create')
  .description('项目负责人或管理员创建功能模块')
  .requiredOption('--name <name>', '模块名称')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .option('--description <text>', '模块边界说明')
  .option('--sort-order <number>', '排序值', '0')
  .action(async (opts: { name: string; project?: string; description?: string; sortOrder: string }) => {
    try {
      const result = await requireApiClient().createModule(await resolveProjectCode(opts.project), {
        name: opts.name,
        description: opts.description,
        sort_order: Number(opts.sortOrder),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

projectModule
  .command('update')
  .description('项目负责人或管理员编辑、排序或归档功能模块')
  .argument('<module_code>')
  .option('--name <name>', '模块名称')
  .option('--description <text>', '模块边界说明')
  .option('--sort-order <number>', '排序值')
  .option('--status <status>', 'active / archived')
  .action(async (moduleCode: string, opts: { name?: string; description?: string; sortOrder?: string; status?: string }) => {
    try {
      const result = await requireApiClient().updateModule(moduleCode, {
        name: opts.name,
        description: opts.description,
        sort_order: opts.sortOrder === undefined ? undefined : Number(opts.sortOrder),
        status: opts.status,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

const phase = program.command('phase').description('项目阶段：create / list / update');

phase
  .command('list')
  .description('列出项目阶段')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .action(async (opts: { project?: string }) => {
    try {
      const result = await requireApiClient().listPhases(await resolveProjectCode(opts.project));
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

phase
  .command('create')
  .description('项目负责人或管理员创建项目阶段')
  .requiredOption('--name <name>', '阶段名称')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .option('--goal <text>', '阶段目标')
  .option('--start-date <date>', '开始日期 YYYY-MM-DD')
  .option('--end-date <date>', '结束日期 YYYY-MM-DD')
  .option('--sort-order <number>', '排序值', '0')
  .action(async (opts: { name: string; project?: string; goal?: string; startDate?: string; endDate?: string; sortOrder: string }) => {
    try {
      const result = await requireApiClient().createPhase(await resolveProjectCode(opts.project), {
        name: opts.name,
        goal: opts.goal,
        start_date: opts.startDate,
        end_date: opts.endDate,
        sort_order: Number(opts.sortOrder),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

phase
  .command('update')
  .description('项目负责人或管理员编辑项目阶段')
  .argument('<phase_code>')
  .option('--name <name>', '阶段名称')
  .option('--goal <text>', '阶段目标')
  .option('--start-date <date>', '开始日期 YYYY-MM-DD')
  .option('--end-date <date>', '结束日期 YYYY-MM-DD')
  .option('--clear-start-date', '清空开始日期')
  .option('--clear-end-date', '清空结束日期')
  .option('--sort-order <number>', '排序值')
  .option('--status <status>', 'planned / active / completed / archived')
  .action(async (phaseCode: string, opts: { name?: string; goal?: string; startDate?: string; endDate?: string; clearStartDate?: boolean; clearEndDate?: boolean; sortOrder?: string; status?: string }) => {
    try {
      const result = await requireApiClient().updatePhase(phaseCode, {
        name: opts.name,
        goal: opts.goal,
        start_date: opts.clearStartDate ? null : opts.startDate,
        end_date: opts.clearEndDate ? null : opts.endDate,
        sort_order: opts.sortOrder === undefined ? undefined : Number(opts.sortOrder),
        status: opts.status,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

const milestone = program.command('milestone').description('项目里程碑：create / list / update');

milestone
  .command('list')
  .description('列出项目里程碑及 Feature 交付进度')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .action(async (opts: { project?: string }) => {
    try {
      const result = await requireApiClient().listMilestones(await resolveProjectCode(opts.project));
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

milestone
  .command('create')
  .description('项目负责人或管理员在阶段中创建里程碑')
  .requiredOption('--phase <phase_code>', '所属项目阶段编码')
  .requiredOption('--name <name>', '里程碑名称')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .option('--goal <text>', '交付目标')
  .option('--start-date <date>', '开始日期 YYYY-MM-DD')
  .option('--target-date <date>', '目标日期 YYYY-MM-DD')
  .option('--owner <user_code>', '负责人用户编码')
  .option('--sort-order <number>', '排序值', '0')
  .action(async (opts: { phase: string; name: string; project?: string; goal?: string; startDate?: string; targetDate?: string; owner?: string; sortOrder: string }) => {
    try {
      const result = await requireApiClient().createMilestone(await resolveProjectCode(opts.project), {
        phase_code: opts.phase,
        name: opts.name,
        goal: opts.goal,
        start_date: opts.startDate,
        target_date: opts.targetDate,
        owner_principal_code: opts.owner,
        sort_order: Number(opts.sortOrder),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

milestone
  .command('update')
  .description('项目负责人或管理员编辑里程碑或调整所属阶段')
  .argument('<milestone_code>')
  .option('--phase <phase_code>', '所属项目阶段编码')
  .option('--name <name>', '里程碑名称')
  .option('--goal <text>', '交付目标')
  .option('--start-date <date>', '开始日期 YYYY-MM-DD')
  .option('--target-date <date>', '目标日期 YYYY-MM-DD')
  .option('--clear-start-date', '清空开始日期')
  .option('--clear-target-date', '清空目标日期')
  .option('--owner <user_code>', '负责人用户编码')
  .option('--sort-order <number>', '排序值')
  .option('--status <status>', 'planned / active / at_risk / completed / cancelled')
  .action(async (milestoneCode: string, opts: { phase?: string; name?: string; goal?: string; startDate?: string; targetDate?: string; clearStartDate?: boolean; clearTargetDate?: boolean; owner?: string; sortOrder?: string; status?: string }) => {
    try {
      const result = await requireApiClient().updateMilestone(milestoneCode, {
        phase_code: opts.phase,
        name: opts.name,
        goal: opts.goal,
        start_date: opts.clearStartDate ? null : opts.startDate,
        target_date: opts.clearTargetDate ? null : opts.targetDate,
        owner_principal_code: opts.owner,
        sort_order: opts.sortOrder === undefined ? undefined : Number(opts.sortOrder),
        status: opts.status,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

const team = program.command('team').description('团队及成员管理');

team
  .command('create')
  .description('创建团队，创建者自动成为团队负责人')
  .requiredOption('--name <name>', '团队名称')
  .action(async (opts: { name: string }) => {
    try {
      const result = await requireApiClient().createTeam({ name: opts.name });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

team
  .command('add')
  .description('团队负责人或管理员添加成员。只有团队负责人可以添加管理员。')
  .argument('<team_code>')
  .argument('<user_code>')
  .requiredOption('--role <role>', 'admin / member')
  .action(async (teamId: string, principal: string, opts: { role: string }) => {
    try {
      const result = await requireApiClient().addTeamMember(teamId, { user_code: principal, role: opts.role });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

team
  .command('list')
  .description('列出当前用户加入的团队')
  .action(async () => {
    try {
      const result = await requireApiClient().listTeams();
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

registerPermissionCommands(program, project, team, { requireApiClient, resolveProjectCode, printResult, failResult });

// ---- defect 命令族（docs/19：Defect 闭环与任务来源分类） ----
const defect = program.command('defect').description('上报、查询、下载缺陷证据与状态流转');

defect
  .command('report')
  .description('上报缺陷，记录实际操作、预期、实际结果及至少一项证据')
  .requiredOption('--feature <feature_code>', '所属 Feature 编码')
  .requiredOption('--title <title>', '缺陷标题')
  .requiredOption('--severity <severity>', 'critical / high / medium / low')
  .requiredOption('--action <text>', '执行的操作或复现步骤')
  .requiredOption('--expected <text>', '预期看到的结果')
  .requiredOption('--actual <text>', '实际发生的结果')
  .option('--evidence-text <text...>', '日志或报错响应，可传多项')
  .option('--evidence-url <url...>', 'HTTP(S) 证据链接，可传多项')
  .option('--evidence-file <path...>', '截图、录屏或其他原始文件，可传多项')
  .option('--description <text>', '补充说明')
  .option('--found-in <version>', '发现版本')
  .option('--related-requirement <requirement_code>', '关联需求编码')
  .action(
    async (
      opts: DefectEvidenceOptions & { feature: string; title: string; severity: string; action: string; expected: string; actual: string; description?: string; foundIn?: string; relatedRequirement?: string },
    ) => {
      try {
        const severity = parseEnum(DefectSeveritySchema, opts.severity);
        if (!severity) {
          throw new DomainError('invalid_severity', `非法严重度：${opts.severity}`, { valid: DefectSeveritySchema.options });
        }
        const result = await requireApiClient().reportDefect({
          feature_code: opts.feature,
          title: opts.title,
          severity,
          action_steps: opts.action,
          expected_result: opts.expected,
          actual_result: opts.actual,
          evidence: defectReportEvidence(opts),
          description: opts.description,
          found_in: opts.foundIn,
          related_requirement_code: opts.relatedRequirement,
        });
        printResult(result);
        if (!result.ok) process.exitCode = 1;
      } catch (e) {
        printResult(failResult(e));
        process.exitCode = 1;
      }
    },
  );

defect
  .command('list')
  .description('查看缺陷、修复轮次 round_code 和修复任务。current_round=true 表示本轮任务。')
  .option('--status <status>', 'reported / triaged / fixing / retest / closed / rejected')
  .option('--project <project_code>', '指定项目')
  .option('--feature <feature_code>', '指定功能')
  .action(async (opts: { status?: string; project?: string; feature?: string }) => {
    try {
      if (opts.status) {
        const parsed = parseEnum(DefectStatusSchema, opts.status);
        if (!parsed) {
          throw new DomainError('invalid_status', `非法状态：${opts.status}`, { valid: DefectStatusSchema.options });
        }
      }
      const query = new URLSearchParams();
      if (opts.status) query.set('status', opts.status);
      if (opts.project) query.set('project_code', opts.project);
      if (opts.feature) query.set('feature_code', opts.feature);
      const result = await requireApiClient().listDefects(query.size ? `?${query}` : '');
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

defect.command('download <defect_code> <index>')
  .description('按 list 返回的 evidence 数组下标（从 0 起）下载附件')
  .requiredOption('--out <path>', '文件保存路径')
  .action((code: string, index: string, opts: { out: string }) => printCommandResult(async () => {
    if (!/^(0|[1-9]\d*)$/.test(index) || !Number.isSafeInteger(Number(index))) {
      throw new DomainError('defect_index_invalid', '证据下标必须是非负整数');
    }
    const result = await requireApiClient().downloadDefectEvidence(code, Number(index));
    if (!result.ok) return result;
    const file = path.resolve(opts.out);
    writeFileSync(file, result.data, { flag: 'wx' });
    return { ok: true, data: { defect_code: code, index: Number(index), file, size_bytes: result.data.byteLength } };
  }));

defect
  .command('transition')
  .description('先用 tsp defect list 核对缺陷。triaged、closed 和 rejected 需要项目负责人或管理员。至少一个本轮修复任务通过验收后才能进入 retest。')
  .argument('<defect_code>')
  .requiredOption('--to <status>', 'triaged / fixing / retest / closed / rejected')
  .option('--fix-task <task_code>', '进入 fixing 时必填，选择该缺陷本轮未取消的 defect-fix 任务')
  .option('--expected-round <round_code|first>', roundHelp)
  .action(async (defectId: string, opts: { to: string; fixTask?: string; expectedRound?: string }) => {
    try {
      const to = parseEnum(DefectStatusSchema, opts.to);
      if (!to) {
        throw new DomainError('defect_transition_invalid', `非法流转目标：${opts.to}`, { valid: DefectStatusSchema.options });
      }
      const expectedRound = parseExpectedRound(opts.expectedRound);
      const result = await requireApiClient().transitionDefect(defectId, {
        to, fix_task_code: opts.fixTask, expected_round_code: expectedRound,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

// ---- user 命令族（docs/23 用户体系：账号创建/列表/禁用） ----
const user = program.command('user').description('用户账号：create / list / disable');

user
  .command('create')
  .description('创建用户账号（仅系统管理员；返回短时有效的初始密码）')
  .argument('<account>')
  .requiredOption('--name <display_name>', '显示名')
  .action(async (account: string, opts: { name: string }) => {
    try {
      const result = await requireApiClient().createUser(account, { display_name: opts.name });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

user
  .command('list')
  .description('用户账号列表')
  .action(async () => {
    try {
      const result = await requireApiClient().listUsers();
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

user
  .command('disable')
  .description('禁用账号（仅系统管理员；不能禁用系统管理员）')
  .argument('<user_code>')
  .action(async (userId: string) => {
    try {
      const result = await requireApiClient().disableUser(userId);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

// ---- whoami：当前会话身份（Agent 在 Run 会话中确认自己是谁） ----
program
  .command('whoami')
  .description('当前会话身份（TSP_PRINCIPAL_CODE / TSP_API_URL）')
  .action(() => {
    printResult({
      ok: true,
      data: {
        principal_code: principalCode(),
        database_configured: Boolean(process.env.TSP_DATABASE_URL?.trim()),
        api_url: configuredApiUrl() || null,
        sync_mode: apiUrlConfigured() ? 'http' : 'api_required',
      },
    });
  });

// ---- workspace 命令族（docs/04/07：Worktree 生命周期） ----
const workspace = program.command('workspace').description('项目工作空间与 Run 工作区操作：init / guidance / create / identify / cleanup');

workspace
  .command('init')
  .description('在独立目录初始化 Git 项目工作空间。同目录同平台同项目的普通绑定可升级，已登记的工作空间会复用。')
  .argument('<project_code>')
  .option('--dir <path>', '项目工作空间目录', '.')
  .option('--name <name>', '云端显示的工作空间名称')
  .action(async (projectCode: string, opts: { dir: string; name?: string }) => {
    try {
      const apiUrl = requireAuthApiUrl();
      const { prepareProjectWorkspace } = await import('./project-workspace.js');
      const { checkProjectBinding, reserveProjectBinding } = await import('./project-binding.js');
      const options = { schemaVersion: 2 };
      checkProjectBinding(opts.dir, projectCode, apiUrl, options);
      const prepared = prepareProjectWorkspace(opts.dir);
      const reservation = reserveProjectBinding(prepared.root, projectCode, apiUrl, options);
      if (reservation.existing) {
        printResult({ ok: true, data: { ...prepared, binding: reservation.existing.binding, binding_path: reservation.existing.path, reused: true } });
        return;
      }
      let bound;
      try {
        const registered = unwrapApiResult(await requireApiClient().registerProjectWorkspace(projectCode, {
          name: opts.name?.trim() || `${hostname()} 项目工作空间`,
        }));
        const workspaceCode = String(registered.project_workspace_code ?? '');
        bound = reservation.publish(workspaceCode);
      } finally {
        reservation.release();
      }
      let guidance: unknown = null;
      try {
        guidance = await generateWorkspaceGuidance({ dir: prepared.root });
      } catch (error) {
        guidance = { error: error instanceof Error ? error.message : String(error) };
      }
      printResult({ ok: true, data: { ...prepared, binding: bound.binding, binding_path: bound.path, reused: false, guidance } });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

workspace
  .command('guidance')
  .description('从平台项目规范生成 AGENTS.md、CLAUDE.md 和规范快照')
  .addHelpText('after', '\n手写文件、Git 跟踪文件和已修改的副本都会保留，并列在 preserved_files 中。如需生成同名文件，请先检查并备份原件。')
  .option('--dir <path>', '工作空间目录', '.')
  .option('--check', '只检查本地快照是否与平台 revision 一致')
  .action(async (opts: { dir: string; check?: boolean }) => {
    try {
      if (opts.check) {
        const data = await checkWorkspaceGuidance({ dir: opts.dir });
        printResult({ ok: true, data });
        if (!data.up_to_date) process.exitCode = 1;
        return;
      }
      printResult({ ok: true, data: await generateWorkspaceGuidance({ dir: opts.dir }) });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

workspace
  .command('create')
  .description('创建 Run 工作区（git worktree + 标准骨架 + workspace.yaml）')
  .requiredOption('--repo <path>', '主仓库路径')
  .requiredOption('--base <commit>', 'git 基线提交')
  .requiredOption('--task <task_code>', '任务编码')
  .option('--run <run_code>', 'Run 编码；默认自动生成')
  .option('--workspace <workspace_code>', 'Workspace 编码；默认自动生成')
  .requiredOption('--profile <profile>', 'Agent Profile')
  .requiredOption('--feature <feature_code>', 'Feature 编码')
  .requiredOption('--project <project_code>', 'Project 编码')
  .option('--snapshot <n>', '项目快照版本', '0')
  .requiredOption('--root <dir>', '工作区根目录（必须不存在）')
  .action(
    (opts: {
      repo: string; base: string; task: string; run?: string; workspace?: string; profile: string;
      feature: string; project: string; snapshot: string; root: string;
    }) => {
      try {
        const profile = parseEnum(ProfileSchema, opts.profile);
        if (!profile) throw new DomainError('invalid_profile', `非法 Profile：${opts.profile}`);
        const result = createWorkspace({
          repoPath: opts.repo,
          workspaceRoot: opts.root,
          baseCommit: opts.base,
          meta: {
            project_code: opts.project,
            feature_code: opts.feature,
            task_code: opts.task,
            run_code: opts.run ?? createPublicCode(),
            workspace_code: opts.workspace ?? createPublicCode(),
            agent_profile: profile,
            project_snapshot: Number(opts.snapshot),
            git_base: opts.base,
          },
        });
        printResult({ ok: true, data: result });
      } catch (e) {
        printResult(failResult(e));
        process.exitCode = 1;
      }
    },
  );

workspace
  .command('identify')
  .description('识别当前工作区（向上查找 .agent/workspace.yaml）')
  .option('--dir <dir>', '起始目录，默认当前目录')
  .action((opts: { dir?: string }) => {
    const found = identifyWorkspace(opts.dir ?? process.cwd());
    if (!found) {
      printResult({ ok: false, error: { code: 'workspace_not_found', message: '未找到 .agent/workspace.yaml' } });
      process.exitCode = 1;
      return;
    }
    printResult({ ok: true, data: found });
  });

workspace
  .command('cleanup')
  .description('清理工作区（引用检查 fail closed → Patch 保护 → 移入回收区）')
  .requiredOption('--root <dir>', '工作区根目录')
  .requiredOption('--recycle-dir <dir>', '回收区目录')
  .option('--dry-run', '只报告动作，不执行')
  .option('--force', '跳过引用检查（仅 db 不可用时由人确认，高风险）')
  .action(async (opts: { root: string; recycleDir: string; dryRun?: boolean; force?: boolean }) => {
    try {
      let referenced = false;
      if (!opts.force) {
        const identified = identifyWorkspace(opts.root);
        if (!identified) {
          throw new DomainError('workspace_not_found', '未找到 .agent/workspace.yaml');
        }
        const api = requireApiClient();
        const task = unwrapApiResult(await api.getTask(identified.meta.task_code));
        const runs = Array.isArray(task.runs) ? task.runs : [];
        referenced = task.handover_pending === true || runs.some((run) => {
          if (typeof run !== 'object' || run === null) return false;
          const record = run as Record<string, unknown>;
          return (record.run_code ?? record.run_id) === identified.meta.run_code
            && ['active', 'suspended', 'preparing'].includes(String(record.status));
        });
      }
      const result = cleanupWorkspace({
        workspaceRoot: opts.root,
        recycleDir: opts.recycleDir,
        dryRun: opts.dryRun,
        isReferenced: () => referenced,
        force: opts.force,
      });
      printResult({ ok: true, data: result });
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

// ---- requirement-doc 命令族：Agent 生成、修订、检索模块化需求文档 ----
const requirementDoc = program.command('requirement-doc').description('协作需求文档：list / search / show / create / revise');

requirementDoc
  .command('list')
  .description('列出项目需求文档索引（可从当前目录项目绑定推断）')
  .option('--project <project_code>', '项目编码')
  .option('--query <query>', '标题、模块、摘要、正文或关键词检索', '')
  .action(async (opts: { project?: string; query: string }) => {
    try {
      const result = await requireApiClient().listRequirementDocuments(await resolveProjectCode(opts.project), opts.query);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

requirementDoc
  .command('search')
  .description('按关键词快速检索需求文档')
  .argument('<query>')
  .option('--project <project_code>', '项目编码')
  .action(async (query: string, opts: { project?: string }) => {
    try {
      const result = await requireApiClient().listRequirementDocuments(await resolveProjectCode(opts.project), query);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

requirementDoc
  .command('show')
  .description('读取一份需求文档的完整当前版本、目录和 Revision')
  .argument('<document_code>')
  .action(async (documentId: string) => {
    try {
      const result = await requireApiClient().getRequirementDocument(documentId);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

requirementDoc
  .command('create')
  .description('从 Markdown 文件上传协作需求文档')
  .requiredOption('--project <project_code>', '项目编码')
  .requiredOption('--module <module_code_or_key>', '功能模块编码；兼容旧模块标识')
  .requiredOption('--title <title>', '文档标题')
  .requiredOption('--summary <summary>', '供 Agent 索引判断的短摘要')
  .requiredOption('--file <path>', 'Markdown 正文文件')
  .option('--keywords <keywords>', '逗号分隔关键词', '')
  .action(async (opts: { project: string; module: string; title: string; summary: string; file: string; keywords: string }) => {
    try {
      const content = readFileSync(path.resolve(opts.file), 'utf8');
      const result = await requireApiClient().createRequirementDocument(opts.project, {
        module_code: opts.module,
        module_key: opts.module,
        title: opts.title,
        summary: opts.summary,
        content,
        keywords: opts.keywords.split(/[,，]/).map((item) => item.trim()).filter(Boolean),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

requirementDoc
  .command('revise')
  .description('创建新的不可变 Revision（未传字段自动继承当前版本，支持 --input-file 与 --body-file）')
  .argument('<document_code>')
  .option('--module <module_code_or_key>', '功能模块编码；省略则继承当前值')
  .option('--title <title>', '文档标题；省略则继承当前值')
  .option('--summary <summary>', '短摘要；省略则继承当前值')
  .option('--file <path>', 'Markdown 正文文件；省略则继承当前正文')
  .option('--body-file <path>', 'Markdown 正文文件（--file 别名）')
  .option('--change <summary>', '本次变更摘要')
  .option('--keywords <keywords>', '逗号分隔关键词；省略则继承当前值')
  .option('--input-file <path>', 'JSON 请求体文件（支持 module_code/title/summary/content/change_summary/keywords）')
  .action(async (documentId: string, opts: {
    module?: string;
    title?: string;
    summary?: string;
    file?: string;
    bodyFile?: string;
    change?: string;
    keywords?: string;
    inputFile?: string;
  }) => {
    try {
      const fromFile = opts.inputFile ? readJsonObjectFile(opts.inputFile) : {};
      const bodyFilePath = opts.bodyFile ?? opts.file;
      let moduleCodeValue = opts.module
        ? (PublicCodeSchema.safeParse(opts.module.trim()).success ? opts.module.trim() : undefined)
        : (typeof fromFile.module_code === 'string' && fromFile.module_code.trim() ? fromFile.module_code.trim() : undefined);
      let moduleKeyValue = opts.module
        ? (PublicCodeSchema.safeParse(opts.module.trim()).success ? undefined : opts.module.trim())
        : (typeof fromFile.module_key === 'string' && fromFile.module_key.trim() ? fromFile.module_key.trim() : undefined);
      let titleValue = opts.title ?? (typeof fromFile.title === 'string' ? fromFile.title : undefined);
      let summaryValue = opts.summary ?? (typeof fromFile.summary === 'string' ? fromFile.summary : undefined);
      let contentValue = bodyFilePath
        ? readTextInputFile(bodyFilePath)
        : (typeof fromFile.content === 'string' ? fromFile.content.replace(/^\uFEFF/, '') : undefined);
      const changeValue = opts.change ?? (typeof fromFile.change_summary === 'string' ? fromFile.change_summary : undefined);
      let keywordsValue: string[] | undefined = opts.keywords !== undefined
        ? opts.keywords.split(/[,，]/).map((item) => item.trim()).filter(Boolean)
        : Array.isArray(fromFile.keywords)
          ? fromFile.keywords.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
          : undefined;

      if (!changeValue || !changeValue.trim()) {
        throw new DomainError('validation_failed', '请通过 --change 或 --input-file 提供本次变更摘要（change_summary）');
      }
      if (
        moduleCodeValue === undefined
        && moduleKeyValue === undefined
        && titleValue === undefined
        && summaryValue === undefined
        && contentValue === undefined
        && keywordsValue === undefined
      ) {
        throw new DomainError('validation_failed', '请至少提供一个要修订的字段（如 --body-file、--file、--title、--summary、--module、--keywords 或 --input-file）');
      }

      const api = requireApiClient();
      const moduleSupplied = moduleCodeValue !== undefined || moduleKeyValue !== undefined;
      if (!moduleSupplied || titleValue === undefined || summaryValue === undefined || contentValue === undefined || keywordsValue === undefined) {
        const current = unwrapApiResult(await api.getRequirementDocument(documentId));
        if (!moduleSupplied) {
          if (typeof current.module_code === 'string' && current.module_code.trim()) {
            moduleCodeValue = current.module_code.trim();
          }
          if (typeof current.module_key === 'string' && current.module_key.trim()) {
            moduleKeyValue = current.module_key.trim();
          }
        }
        if (titleValue === undefined) titleValue = typeof current.title === 'string' ? current.title : '';
        if (summaryValue === undefined) summaryValue = typeof current.summary === 'string' ? current.summary : '';
        if (contentValue === undefined) {
          const revisions = Array.isArray(current.revisions) ? current.revisions as Array<Record<string, unknown>> : [];
          const latest = revisions.find((rev) => rev.revision === current.current_revision) ?? revisions[0];
          contentValue = typeof current.content === 'string'
            ? current.content
            : (typeof latest?.content === 'string' ? latest.content : '');
        }
        if (keywordsValue === undefined) {
          keywordsValue = Array.isArray(current.keywords)
            ? current.keywords.filter((item): item is string => typeof item === 'string')
            : [];
        }
      }

      const result = await api.reviseRequirementDocument(documentId, {
        ...(moduleCodeValue ? { module_code: moduleCodeValue } : {}),
        ...(moduleKeyValue ? { module_key: moduleKeyValue } : {}),
        title: titleValue,
        summary: summaryValue,
        content: contentValue,
        change_summary: changeValue.trim(),
        keywords: keywordsValue,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

requirementDoc
  .command('reviews')
  .description('查看需求文档各 Revision 的可选评审记录')
  .argument('<document_code>')
  .action(async (documentCode: string) => {
    try {
      const result = await requireApiClient().listRequirementDocumentReviews(documentCode);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) { printResult(failResult(error)); process.exitCode = 1; }
  });

requirementDoc
  .command('review-start')
  .description('为需求文档当前 Revision 发起可选评审；不阻塞提炼需求项或创建任务草稿')
  .argument('<document_code>')
  .action(async (documentCode: string) => {
    try {
      const result = await requireApiClient().startRequirementDocumentReview(documentCode);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) { printResult(failResult(error)); process.exitCode = 1; }
  });

requirementDoc
  .command('review-vote')
  .description('对指定文档版本评审表达意见')
  .argument('<review_code>')
  .requiredOption('--vote <vote>', 'support / changes_requested / abstain')
  .option('--comment <text>', '补充意见', '')
  .action(async (reviewCode: string, opts: { vote: string; comment: string }) => {
    try {
      if (!['support', 'changes_requested', 'abstain'].includes(opts.vote)) throw new DomainError('requirement_review_vote_invalid', `非法评审意见：${opts.vote}`);
      const result = await requireApiClient().voteRequirementDocumentReview(reviewCode, { vote: opts.vote, comment: opts.comment });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) { printResult(failResult(error)); process.exitCode = 1; }
  });

requirementDoc
  .command('review-close')
  .description('结束评审并记录结论')
  .argument('<review_code>')
  .requiredOption('--conclusion <conclusion>', 'passed / changes_requested / no_consensus')
  .action(async (reviewCode: string, opts: { conclusion: string }) => {
    try {
      if (!['passed', 'changes_requested', 'no_consensus'].includes(opts.conclusion)) throw new DomainError('requirement_review_conclusion_invalid', `非法评审结论：${opts.conclusion}`);
      const result = await requireApiClient().closeRequirementDocumentReview(reviewCode, { conclusion: opts.conclusion });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) { printResult(failResult(error)); process.exitCode = 1; }
  });

// ---- idea / topic：需求发现、讨论与可追溯决策 ----
const idea = program.command('idea').description('想法池：create / list / search / archive / restore');

idea.command('list').option('--project <project_code>', '项目编码；默认从当前目录绑定推断').option('--query <query>', '关键词检索', '').action(async (opts: { project?: string; query: string }) => {
  try { const result = await requireApiClient().listRequirementIdeas(await resolveProjectCode(opts.project), opts.query); printResult(result); if (!result.ok) process.exitCode = 1; }
  catch (error) { printResult(failResult(error)); process.exitCode = 1; }
});
idea.command('search').argument('<query>').option('--project <project_code>', '项目编码；默认从当前目录绑定推断').action(async (query: string, opts: { project?: string }) => {
  try { const result = await requireApiClient().listRequirementIdeas(await resolveProjectCode(opts.project), query); printResult(result); if (!result.ok) process.exitCode = 1; }
  catch (error) { printResult(failResult(error)); process.exitCode = 1; }
});
idea.command('create').requiredOption('--title <title>', '一句话想法').option('--detail <text>', '补充观察').option('--source <source>', '来源').option('--project <project_code>', '项目编码；默认从当前目录绑定推断').action(async (opts: { title: string; detail?: string; source?: string; project?: string }) => {
  try { const result = await requireApiClient().createRequirementIdea(await resolveProjectCode(opts.project), { title: opts.title, detail: opts.detail, source: opts.source }); printResult(result); if (!result.ok) process.exitCode = 1; }
  catch (error) { printResult(failResult(error)); process.exitCode = 1; }
});
idea.command('archive').argument('<idea_code>').action(async (ideaCode: string) => { try { const result = await requireApiClient().updateRequirementIdea(ideaCode, { status: 'archived' }); printResult(result); if (!result.ok) process.exitCode = 1; } catch (error) { printResult(failResult(error)); process.exitCode = 1; } });
idea.command('restore').argument('<idea_code>').action(async (ideaCode: string) => { try { const result = await requireApiClient().updateRequirementIdea(ideaCode, { status: 'active' }); printResult(result); if (!result.ok) process.exitCode = 1; } catch (error) { printResult(failResult(error)); process.exitCode = 1; } });

const topic = program.command('topic').description('需求议题：create / list / show / comment / alternative / feedback / decide / link-ideas / link-documents');
topic.command('list').option('--project <project_code>', '项目编码；默认从当前目录绑定推断').option('--query <query>', '关键词检索', '').action(async (opts: { project?: string; query: string }) => { try { const result = await requireApiClient().listRequirementTopics(await resolveProjectCode(opts.project), opts.query); printResult(result); if (!result.ok) process.exitCode = 1; } catch (error) { printResult(failResult(error)); process.exitCode = 1; } });
topic.command('show').argument('<topic_code>').action(async (topicCode: string) => { try { const result = await requireApiClient().getRequirementTopic(topicCode); printResult(result); if (!result.ok) process.exitCode = 1; } catch (error) { printResult(failResult(error)); process.exitCode = 1; } });
topic.command('create').requiredOption('--title <title>', '议题名称').requiredOption('--problem <text>', '要解决的问题').option('--goal <text>', '期望结果').option('--ideas <codes>', '来源想法编码，逗号分隔').option('--project <project_code>', '项目编码；默认从当前目录绑定推断').action(async (opts: { title: string; problem: string; goal?: string; ideas?: string; project?: string }) => { try { const result = await requireApiClient().createRequirementTopic(await resolveProjectCode(opts.project), { title: opts.title, problem_statement: opts.problem, goal: opts.goal, idea_codes: opts.ideas?.split(',').map((code) => code.trim()).filter(Boolean) ?? [] }); printResult(result); if (!result.ok) process.exitCode = 1; } catch (error) { printResult(failResult(error)); process.exitCode = 1; } });

function registerTopicEntryCommand(name: 'comment' | 'alternative' | 'feedback', description: string) {
  topic.command(name).description(description).argument('<topic_code>').requiredOption('--content <text>', '记录内容').option('--source-type <type>', '反馈来源实体类型').option('--source-code <code>', '反馈来源实体公开编码').action(async (topicCode: string, opts: { content: string; sourceType?: string; sourceCode?: string }) => {
    try { const result = await requireApiClient().addRequirementTopicEntry(topicCode, { entry_type: name, content: opts.content, source_entity_type: opts.sourceType, source_entity_code: opts.sourceCode }); printResult(result); if (!result.ok) process.exitCode = 1; }
    catch (error) { printResult(failResult(error)); process.exitCode = 1; }
  });
}
registerTopicEntryCommand('comment', '补充议题讨论');
registerTopicEntryCommand('alternative', '记录一个备选方案');
registerTopicEntryCommand('feedback', '从设计、开发或缺陷反馈回议题并重新讨论');
topic.command('decide').description('形成新决策，可显式替代历史决策').argument('<topic_code>').requiredOption('--content <text>', '决策内容').option('--rationale <text>', '决策依据与取舍').option('--supersedes <entry_code>', '被替代的历史决策记录编码').action(async (topicCode: string, opts: { content: string; rationale?: string; supersedes?: string }) => { try { const result = await requireApiClient().addRequirementTopicEntry(topicCode, { entry_type: 'decision', content: opts.content, rationale: opts.rationale, supersedes_entry_code: opts.supersedes }); printResult(result); if (!result.ok) process.exitCode = 1; } catch (error) { printResult(failResult(error)); process.exitCode = 1; } });
topic.command('link-ideas').argument('<topic_code>').requiredOption('--ideas <codes>', '想法公开编码，逗号分隔').action(async (topicCode: string, opts: { ideas: string }) => { try { const result = await requireApiClient().linkRequirementTopicIdeas(topicCode, opts.ideas.split(',').map((code) => code.trim()).filter(Boolean)); printResult(result); if (!result.ok) process.exitCode = 1; } catch (error) { printResult(failResult(error)); process.exitCode = 1; } });
topic.command('link-documents').argument('<topic_code>').requiredOption('--documents <codes>', '需求文档公开编码，逗号分隔').action(async (topicCode: string, opts: { documents: string }) => { try { const result = await requireApiClient().linkRequirementTopicDocuments(topicCode, opts.documents.split(',').map((code) => code.trim()).filter(Boolean)); printResult(result); if (!result.ok) process.exitCode = 1; } catch (error) { printResult(failResult(error)); process.exitCode = 1; } });

// ---- docs 命令族：项目文档库，多级目录与不可变 Revision ----
const docs = program.command('docs').alias('handoff').description('项目文档库：资料检索 index / glob / grep / read，文档管理 list / search / show / create / upload / revise');
registerProjectMaterialCommands(docs, printResult);
docs.addHelpText('after', '\n' + documentPlacementGuide);

docs
  .command('list')
  .description('列出项目文档目录和文档，可从当前项目工作空间推断项目编码')
  .option('--project <project_code>', '项目编码')
  .option('--query <query>', '标题、摘要或正文检索', '')
  .action(async (opts: { project?: string; query: string }) => {
    try {
      const result = await requireApiClient().listHandoffLibrary(await resolveProjectCode(opts.project), opts.query);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

docs
  .command('search')
  .description('检索接口、部署、数据、发布等项目文档')
  .argument('<query>')
  .option('--project <project_code>', '项目编码')
  .action(async (query: string, opts: { project?: string }) => {
    try {
      const result = await requireApiClient().listHandoffLibrary(await resolveProjectCode(opts.project), query);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

docs
  .command('show')
  .description('读取文档、来源和历史；架构图源见 architecture_document，测试资料见 testing_asset；完整源内容使用 architecture show 或 test asset show，测试文件使用 test asset download')
  .argument('<document_code>')
  .option('--output <path>', '将当前正文写入本地 Markdown 文件（架构与测试资料仅导出说明；原文件请使用对应下载命令）')
  .action(async (documentCode: string, opts: { output?: string }) => {
    try {
      const result = await requireApiClient().getHandoffDocument(documentCode);
      if (!result.ok || !opts.output) {
        printResult(result);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      const outputPath = path.resolve(opts.output);
      writeFileSync(outputPath, String(result.data.content ?? ''), 'utf8');
      printResult({ ok: true, data: { ...result.data, exported_path: outputPath } });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

docs
  .command('folder-create')
  .description('在项目文档库创建文件夹，可指定父文件夹')
  .requiredOption('--name <name>', '文件夹名称')
  .option('--project <project_code>', '项目编码；默认从当前项目工作空间推断')
  .option('--parent <folder_code>', '普通父文件夹编码；系统文件夹不允许子文件夹')
  .action(async (opts: { name: string; project?: string; parent?: string }) => {
    try {
      const result = await requireApiClient().createHandoffFolder(await resolveProjectCode(opts.project), {
        name: opts.name,
        parent_folder_code: opts.parent ?? null,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

docs
  .command('folder-update')
  .description('重命名、移动或归档普通文件夹；系统文件夹固定不可修改')
  .argument('<folder_code>')
  .option('--name <name>', '新名称')
  .option('--parent <folder_code>', '移动到父文件夹')
  .option('--root', '移动到项目文档库根目录')
  .option('--status <status>', 'active / archived')
  .action(async (folderCode: string, opts: { name?: string; parent?: string; root?: boolean; status?: string }) => {
    try {
      const result = await requireApiClient().updateHandoffFolder(folderCode, {
        ...(opts.name !== undefined ? { name: opts.name } : {}),
        ...(opts.root ? { parent_folder_code: null } : opts.parent ? { parent_folder_code: opts.parent } : {}),
        ...(opts.status !== undefined ? { status: opts.status } : {}),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

docs
  .command('create')
  .description('从本地 Markdown 文件上传一份项目文档')
  .addHelpText('after', '\n' + documentPlacementGuide)
  .requiredOption('--title <title>', '文档标题')
  .requiredOption('--file <path>', '本地 Markdown 文件')
  .option('--project <project_code>', '项目编码；默认从当前项目工作空间推断')
  .option('--folder <folder_code>', '所属文件夹编码；不传则放在根目录')
  .option('--kind <kind>', 'doc / api / diagram；兼容 general / integration / deployment / data / operations / release', 'doc')
  .option('--summary <summary>', '供人和 Agent 判断用途的短摘要', '')
  .action(async (opts: { title: string; file: string; project?: string; folder?: string; kind: string; summary: string }) => {
    try {
      const kind = parseEnum(HandoffDocumentKindSchema, opts.kind);
      if (!kind) throw new DomainError('project_document_kind_invalid', `非法项目文档类型：${opts.kind}`, { valid: HandoffDocumentKindSchema.options });
      const result = await requireApiClient().createHandoffDocument(await resolveProjectCode(opts.project), {
        folder_code: opts.folder ?? null,
        kind,
        title: opts.title,
        summary: opts.summary,
        content: readFileSync(path.resolve(opts.file), 'utf8'),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

docs
  .command('upload')
  .addHelpText('after', '\n' + documentPlacementGuide)
  .description('上传单个 Markdown，或递归上传文件夹及其中的 Markdown 文档')
  .argument('<path>', '本地 .md/.markdown/.txt 文件或文件夹')
  .option('--project <project_code>', '项目编码；默认从当前项目工作空间推断')
  .option('--folder <folder_code>', '上传到指定云端父文件夹；不传则放在根目录')
  .option('--kind <kind>', 'auto / doc / api / diagram；兼容旧分类值', 'auto')
  .option('--name <name>', '上传文件夹时使用的云端根文件夹名称')
  .option('--title <title>', '上传单个文件时覆盖文档标题')
  .option('--summary <summary>', '上传单个文件时覆盖文档摘要')
  .action(async (inputPath: string, opts: {
    project?: string; folder?: string; kind: string; name?: string; title?: string; summary?: string;
  }) => {
    try {
      const explicitKind = opts.kind === 'auto' ? null : parseEnum(HandoffDocumentKindSchema, opts.kind);
      if (opts.kind !== 'auto' && !explicitKind) {
        throw new DomainError('project_document_kind_invalid', `非法项目文档类型：${opts.kind}`, {
          valid: ['auto', ...HandoffDocumentKindSchema.options],
        });
      }
      const plan = collectHandoffUploadPlan(inputPath);
      const projectCode = await resolveProjectCode(opts.project);
      const api = requireApiClient();
      const folderCodes = new Map<string, string>();
      const createdFolders: Array<{ folder_code: string; relative_path: string; name: string }> = [];
      const createdDocuments: Array<{ document_code: string; relative_path: string; title: string; kind: string }> = [];

      if (plan.source_type === 'directory') {
        const rootFolder = unwrapApiResult(await api.createHandoffFolder(projectCode, {
          name: opts.name?.trim() || plan.root_name,
          parent_folder_code: opts.folder ?? null,
        }));
        const rootFolderCode = String(rootFolder.folder_code ?? '');
        if (!rootFolderCode) throw new DomainError('api_bad_response', '创建文档根文件夹后未返回 folder_code');
        folderCodes.set('', rootFolderCode);
        createdFolders.push({ folder_code: rootFolderCode, relative_path: '.', name: String(rootFolder.name ?? plan.root_name) });

        for (const directory of plan.directories) {
          const parentFolderCode = folderCodes.get(directory.parent_relative_path ?? '');
          if (!parentFolderCode) {
            throw new DomainError('handoff_upload_parent_missing', `无法解析本地文件夹的云端父目录：${directory.relative_path}`);
          }
          const created = unwrapApiResult(await api.createHandoffFolder(projectCode, {
            name: directory.name,
            parent_folder_code: parentFolderCode,
          }));
          const folderCode = String(created.folder_code ?? '');
          if (!folderCode) throw new DomainError('api_bad_response', `创建文档文件夹后未返回 folder_code：${directory.relative_path}`);
          folderCodes.set(directory.relative_path, folderCode);
          createdFolders.push({ folder_code: folderCode, relative_path: directory.relative_path, name: directory.name });
        }
      }

      for (const localDocument of plan.documents) {
        const folderCode = plan.source_type === 'directory'
          ? folderCodes.get(localDocument.parent_relative_path ?? '')
          : opts.folder ?? null;
        if (plan.source_type === 'directory' && !folderCode) {
          throw new DomainError('handoff_upload_parent_missing', `无法解析文档的云端文件夹：${localDocument.relative_path}`);
        }
        const kind = explicitKind ?? localDocument.inferred_kind;
        const created = unwrapApiResult(await api.createHandoffDocument(projectCode, {
          folder_code: folderCode,
          kind,
          title: plan.source_type === 'file' && opts.title?.trim() ? opts.title.trim() : localDocument.title,
          summary: plan.source_type === 'file' && opts.summary !== undefined ? opts.summary : localDocument.summary,
          content: readFileSync(localDocument.absolute_path, 'utf8'),
        }));
        const documentCode = String(created.document_code ?? '');
        if (!documentCode) throw new DomainError('api_bad_response', `创建项目文档后未返回 document_code：${localDocument.relative_path}`);
        createdDocuments.push({
          document_code: documentCode,
          relative_path: localDocument.relative_path,
          title: String(created.title ?? localDocument.title),
          kind,
        });
      }

      printResult({
        ok: true,
        data: {
          project_code: projectCode,
          source_path: plan.source_path,
          source_type: plan.source_type,
          folders_created: createdFolders.length,
          documents_created: createdDocuments.length,
          folders: createdFolders,
          documents: createdDocuments,
        },
      });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

docs
  .command('revise')
  .description('从本地 Markdown 文件创建新的不可变项目文档 Revision')
  .argument('<document_code>')
  .requiredOption('--file <path>', '本地 Markdown 文件')
  .requiredOption('--change <summary>', '本次变更摘要')
  .option('--title <title>', '新标题；不传则保留')
  .option('--summary <summary>', '新摘要；不传则保留')
  .option('--folder <folder_code>', '移动到指定文件夹；不传则保留')
  .option('--kind <kind>', 'doc / api / diagram；兼容旧分类值，不传则保留')
  .option('--status <status>', 'active / archived；不传则保留')
  .action(async (documentCode: string, opts: {
    file: string; change: string; title?: string; summary?: string; folder?: string; kind?: string; status?: string;
  }) => {
    try {
      const api = requireApiClient();
      const current = unwrapApiResult(await api.getHandoffDocument(documentCode));
      const kind = opts.kind === undefined ? String(current.legacy_kind ?? current.kind ?? 'doc') : parseEnum(HandoffDocumentKindSchema, opts.kind);
      if (!kind) throw new DomainError('project_document_kind_invalid', `非法项目文档类型：${opts.kind}`, { valid: HandoffDocumentKindSchema.options });
      const result = await api.reviseHandoffDocument(documentCode, {
        ...(opts.folder !== undefined ? { folder_code: opts.folder } : {}),
        kind,
        title: opts.title ?? String(current.title ?? ''),
        summary: opts.summary ?? String(current.summary ?? ''),
        content: readFileSync(path.resolve(opts.file), 'utf8'),
        change_summary: opts.change,
        ...(opts.status !== undefined ? { status: opts.status } : {}),
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

// ---- design 命令族：Agent 上传、修订、检索并导出视觉原型及配套说明 ----
interface DesignContentOptions { file?: string; image?: string; url?: string; attachment?: string }

function designContent(opts: DesignContentOptions, required: boolean): Record<string, unknown> {
  const inputs = [opts.file, opts.image, opts.url, opts.attachment].filter((value) => value !== undefined);
  if (inputs.length > 1 || (required && inputs.length === 0)) {
    throw new DomainError('design_source_invalid', '请选择且仅选择 --file、--image、--url 或 --attachment；修订时可省略以保留当前材料');
  }
  if (opts.url !== undefined) {
    let url: URL;
    try { url = new URL(opts.url); } catch { throw new DomainError('design_url_invalid', '链接必须是有效的 HTTP 或 HTTPS URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new DomainError('design_url_invalid', '链接必须使用 HTTP 或 HTTPS，且不能包含用户名或密码');
    return { content_kind: 'url', external_url: opts.url.trim(), html_content: '' };
  }
  if (opts.attachment !== undefined) {
    const filePath = path.resolve(opts.attachment);
    if (!statSync(filePath).isFile() || statSync(filePath).size > 20 * 1024 * 1024) throw new DomainError('design_file_invalid', '附件必须是文件且不能超过 20 MiB');
    return { content_kind: 'file', html_content: '', file_name: path.basename(filePath), file_mime_type: 'application/octet-stream', file_content_base64: readFileSync(filePath).toString('base64') };
  }
  if (opts.image !== undefined) {
    const imagePath = path.resolve(opts.image);
    const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' } as Record<string, string>)[path.extname(imagePath).toLowerCase()];
    if (!mime || !statSync(imagePath).isFile() || statSync(imagePath).size > 4 * 1024 * 1024) throw new DomainError('design_image_invalid', '图片支持 PNG、JPEG、WebP 或 GIF，且不能超过 4 MiB');
    const alt = path.basename(imagePath).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return { content_kind: 'image', html_content: `<!doctype html><html><head><meta charset="UTF-8"><meta name="acp-prototype-kind" content="image"></head><body><img src="data:${mime};base64,${readFileSync(imagePath).toString('base64')}" alt="${alt}"></body></html>` };
  }
  return opts.file === undefined ? {} : { content_kind: 'html', html_content: readFileSync(path.resolve(opts.file), 'utf8') };
}

const design = program.command('design').description('视觉与交互原型：list / show / create / revise / download');

design
  .command('list')
  .description('列出项目设计原型，可按标题或摘要检索')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .option('--query <query>', '标题或摘要检索', '')
  .option('--status <status>', 'draft / ready / archived', '')
  .action(async (opts: { project?: string; query: string; status: string }) => {
    try {
      const result = await requireApiClient().listDesignPrototypes(
        await resolveProjectCode(opts.project), opts.query, opts.status,
      );
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

design
  .command('show')
  .description('查看当前原型 Revision；可分别导出 HTML 与配套设计说明')
  .argument('<prototype_code>')
  .option('--output <path>', '将当前 HTML Revision 写入本地文件')
  .option('--notes-output <path>', '将当前配套设计说明写入 Markdown 文件')
  .action(async (prototypeCode: string, opts: { output?: string; notesOutput?: string }) => {
    try {
      const result = await requireApiClient().getDesignPrototype(prototypeCode);
      if (!result.ok) {
        printResult(result);
        process.exitCode = 1;
        return;
      }
      if (!opts.output && !opts.notesOutput) {
        printResult(result);
        return;
      }
      const html = typeof result.data.html_content === 'string' ? result.data.html_content : '';
      const notes = typeof result.data.notes_markdown === 'string' ? result.data.notes_markdown : '';
      const outputPath = opts.output ? path.resolve(opts.output) : undefined;
      const notesOutputPath = opts.notesOutput ? path.resolve(opts.notesOutput) : undefined;
      if (outputPath && ['url', 'file'].includes(String(result.data.content_kind))) throw new DomainError('design_export_unsupported', '链接不导出 HTML；附件请使用 design download 并指定 --revision 和 --out');
      if (outputPath) writeFileSync(outputPath, html, 'utf8');
      if (notesOutputPath) writeFileSync(notesOutputPath, notes, 'utf8');
      printResult({ ok: true, data: { ...result.data, exported_path: outputPath, notes_exported_path: notesOutputPath } });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

design
  .command('download <prototype_code>')
  .description('使用当前身份下载指定 Revision 的原始附件')
  .requiredOption('--revision <number>', '附件版本号')
  .requiredOption('--out <path>', '保存附件的本地路径')
  .option('--force', '显式覆盖已有文件')
  .action(async (prototypeCode: string, opts: { revision: string; out: string; force?: boolean }) => {
    try {
      const revision = Number(opts.revision);
      if (!/^\d+$/.test(opts.revision) || !Number.isSafeInteger(revision) || revision < 1) throw new DomainError('design_revision_invalid', 'Revision 必须是正整数');
      const outputPath = path.resolve(opts.out);
      if (!opts.force && existsSync(outputPath)) throw new DomainError('output_exists', '目标文件已存在；请更换 --out 或显式使用 --force');
      const data = unwrapApiResult(await requireApiClient().downloadDesignPrototypeFile(prototypeCode, revision));
      writeFileSync(outputPath, data, { flag: opts.force ? 'w' : 'wx' });
      printResult({ ok: true, data: { prototype_code: prototypeCode, revision, exported_path: outputPath, file_size: data.byteLength } });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

design
  .command('create')
  .description('上传 HTML、图片或附件，或保存外部 URL')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .requiredOption('--title <title>', '原型标题')
  .option('--file <path>', '本地 HTML 文件；与其他材料选项互斥')
  .option('--image <path>', '本地 PNG / JPEG / WebP / GIF 图片，最多 4 MiB')
  .option('--url <url>', 'HTTP 或 HTTPS 链接')
  .option('--attachment <path>', '保留原始内容的任意附件，最多 20 MiB')
  .option('--notes-file <path>', '配套设计说明 Markdown 文件')
  .option('--summary <summary>', '原型目标与适用范围', '')
  .option('--requirements <codes>', '关联需求编码，逗号分隔', '')
  .option('--status <status>', 'draft / ready', 'draft')
  .action(async (opts: DesignContentOptions & { project?: string; title: string; notesFile?: string; summary: string; requirements: string; status: string }) => {
    try {
      const content = designContent(opts, true);
      const result = await requireApiClient().createDesignPrototype(await resolveProjectCode(opts.project), {
        title: opts.title,
        summary: opts.summary,
        ...content,
        notes_markdown: opts.notesFile ? readFileSync(path.resolve(opts.notesFile), 'utf8') : '',
        requirement_codes: opts.requirements.split(/[,，]/).map((item) => item.trim()).filter(Boolean),
        status: opts.status,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

design
  .command('revise')
  .description('创建新的不可变原型 Revision；省略材料参数则保留原内容')
  .argument('<prototype_code>')
  .option('--file <path>', '本地 HTML 文件；与其他材料选项互斥')
  .option('--image <path>', '本地 PNG / JPEG / WebP / GIF 图片，最多 4 MiB')
  .option('--url <url>', 'HTTP 或 HTTPS 链接')
  .option('--attachment <path>', '保留原始内容的任意附件，最多 20 MiB')
  .option('--notes-file <path>', '配套设计说明 Markdown 文件；不传则保留当前版本')
  .requiredOption('--change <summary>', '本次设计变更摘要')
  .option('--title <title>', '新标题；不传则保留')
  .option('--summary <summary>', '新摘要；不传则保留')
  .option('--requirements <codes>', '关联需求编码，逗号分隔；不传则保留')
  .option('--status <status>', 'draft / ready / archived；不传则保留')
  .action(async (prototypeCode: string, opts: DesignContentOptions & {
    notesFile?: string; change: string; title?: string; summary?: string; requirements?: string; status?: string;
  }) => {
    try {
      const content = designContent(opts, false);
      const api = requireApiClient();
      const current = unwrapApiResult(await api.getDesignPrototype(prototypeCode));
      const linkedRequirements = Array.isArray(current.linked_requirements)
        ? current.linked_requirements.flatMap((item) => {
          if (typeof item !== 'object' || item === null) return [];
          const code = (item as Record<string, unknown>).requirement_code;
          return typeof code === 'string' ? [code] : [];
        })
        : [];
      const result = await api.reviseDesignPrototype(prototypeCode, {
        title: opts.title ?? String(current.title ?? ''),
        summary: opts.summary ?? String(current.summary ?? ''),
        ...content,
        notes_markdown: opts.notesFile === undefined
          ? String(current.notes_markdown ?? '')
          : readFileSync(path.resolve(opts.notesFile), 'utf8'),
        requirement_codes: opts.requirements === undefined
          ? linkedRequirements
          : opts.requirements.split(/[,，]/).map((item) => item.trim()).filter(Boolean),
        status: opts.status ?? String(current.status ?? 'draft'),
        change_summary: opts.change,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

// ---- requirement 命令族（结构化条目：稳定引用、任务关联与验收） ----
const requirement = program.command('requirement').description('需求条目、状态与版本基线');

async function printCommandResult<T>(call: () => Promise<CliErrorResult | CliSuccessResult<T>>): Promise<void> {
  try {
    const result = await call();
    printResult(result);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    printResult(failResult(error));
    process.exitCode = 1;
  }
}

requirement.command('transition <requirement_code>')
  .description('按当前项目权限与需求状态推进流程')
  .requiredOption('--to <status>', 'draft / clarifying / confirmed / implementing / delivered / change_proposed / deprecated')
  .action((code: string, opts: { to: string }) =>
    printCommandResult(() => requireApiClient().transitionRequirement(code, opts.to)));

const requirementBaseline = requirement.command('baseline').description('查阅和冻结需求修订');
requirementBaseline.command('list')
  .option('--project <project_code>', '默认当前目录绑定项目')
  .action((opts: { project?: string }) =>
    printCommandResult(async () => requireApiClient().listRequirementBaselines(await resolveProjectCode(opts.project))));
requirementBaseline.command('create')
  .option('--project <project_code>', '默认当前目录绑定项目')
  .requiredOption('--name <name>', '基线名称')
  .requiredOption('--scope <scope>', '范围说明')
  .requiredOption('--reason <reason>', '冻结原因')
  .requiredOption('--item <code@revision...>', '需求编码与确切修订，例如 CODE@2')
  .option('--parent <code>', '期望的父基线编码；none 表示期望项目目前无基线')
  .action((opts: { project?: string; name: string; scope: string; reason: string; item: string[]; parent?: string }) =>
    printCommandResult(async () => {
      const requirements = opts.item.map(item => {
        const match = /^([A-Za-z0-9]+)@([1-9]\d*)$/.exec(item);
        if (!match || !Number.isSafeInteger(Number(match[2]))) throw new DomainError('baseline_item_invalid', '请用需求编码@正整数修订');
        return { requirement_code: match[1], revision: Number(match[2]) };
      });
      return requireApiClient().createRequirementBaseline(await resolveProjectCode(opts.project), {
        name: opts.name, scope: opts.scope, reason: opts.reason, requirements,
        parent_baseline_code: opts.parent === 'none' ? null : opts.parent,
      });
    }));

requirement
  .command('create')
  .description('创建需求项；先按文档/模块提炼，Feature 可在梳理后绑定')
  .option('--feature <feature_code>', '所属 Feature 编码（可后续绑定）')
  .option('--module <module_code>', '所属功能模块编码；有来源文档时默认继承')
  .requiredOption('--title <title>', '需求标题')
  .requiredOption('--body <body>', '需求正文')
  .option('--document <document_code>', '来源需求文档编码')
  .action(async (opts: { feature?: string; module?: string; title: string; body: string; document?: string }) => {
    try {
      const result = await requireApiClient().createRequirement({
        feature_code: opts.feature,
        module_code: opts.module,
        document_code: opts.document,
        title: opts.title,
        body: opts.body,
      });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

requirement
  .command('list')
  .description('列出当前项目的结构化需求项')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .option('--query <query>', '按编码、标题、正文或 Feature 检索', '')
  .action(async (opts: { project?: string; query: string }) => {
    try {
      const result = await requireApiClient().listRequirements(await resolveProjectCode(opts.project), opts.query);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

requirement
  .command('show')
  .description('查看需求详情及关联任务')
  .argument('<requirement_code>')
  .action(async (requirementId: string) => {
    try {
      const result = await requireApiClient().getRequirement(requirementId);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

requirement
  .command('update')
  .description('项目负责人或管理员编辑需求项正文、验收标准和待澄清问题，支持部分更新与文件入参')
  .argument('<requirement_code>')
  .option('--title <title>', '需求标题；不传则保留当前值')
  .option('--body <body>', '需求正文；不传则保留当前值')
  .option('--body-file <path>', '从 UTF-8 文件读取需求正文')
  .option('--feature <feature_code>', '绑定或移动到 Feature')
  .option('--module <module_code>', '绑定或移动到功能模块')
  .option('--acceptance <json>', '验收标准 JSON 数组；不传则保留当前值')
  .option('--acceptance-file <path>', '从 JSON 文件读取验收标准数组')
  .option('--open-questions <json>', '待澄清问题字符串 JSON 数组；不传则保留当前值')
  .option('--open-questions-file <path>', '从 JSON 文件读取待澄清问题数组')
  .option('--input-file <path>', 'JSON 请求体文件（可包含 title/body/feature_code/module_code/acceptance_criteria/open_questions）')
  .action(async (requirementId: string, opts: {
    title?: string;
    body?: string;
    bodyFile?: string;
    feature?: string;
    module?: string;
    acceptance?: string;
    acceptanceFile?: string;
    openQuestions?: string;
    openQuestionsFile?: string;
    inputFile?: string;
  }) => {
    try {
      const fromFile = opts.inputFile ? readJsonObjectFile(opts.inputFile) : {};
      const title = opts.title ?? (typeof fromFile.title === 'string' ? fromFile.title : undefined);
      const body = opts.bodyFile
        ? readTextInputFile(opts.bodyFile)
        : (opts.body ?? (typeof fromFile.body === 'string' ? fromFile.body.replace(/^\uFEFF/, '') : undefined));
      const featureCode = opts.feature ?? (typeof fromFile.feature_code === 'string' ? fromFile.feature_code : undefined);
      const moduleCode = opts.module ?? (typeof fromFile.module_code === 'string' ? fromFile.module_code : undefined);

      let acceptanceCriteria: Array<{ id: string; text: string }> | undefined;
      if (opts.acceptanceFile) {
        acceptanceCriteria = parseAcceptanceJson(readTextInputFile(opts.acceptanceFile));
      } else if (opts.acceptance !== undefined) {
        acceptanceCriteria = parseAcceptanceJson(opts.acceptance);
      } else if (fromFile.acceptance_criteria !== undefined) {
        acceptanceCriteria = parseAcceptanceJson(JSON.stringify(fromFile.acceptance_criteria));
      }

      let openQuestions: string[] | undefined;
      if (opts.openQuestionsFile) {
        openQuestions = parseStringArrayJson(readTextInputFile(opts.openQuestionsFile));
      } else if (opts.openQuestions !== undefined) {
        openQuestions = parseStringArrayJson(opts.openQuestions);
      } else if (fromFile.open_questions !== undefined) {
        openQuestions = parseStringArrayJson(JSON.stringify(fromFile.open_questions));
      }

      const payload: Record<string, unknown> = {
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(featureCode !== undefined ? { feature_code: featureCode } : {}),
        ...(moduleCode !== undefined ? { module_code: moduleCode } : {}),
        ...(acceptanceCriteria !== undefined ? { acceptance_criteria: acceptanceCriteria } : {}),
        ...(openQuestions !== undefined ? { open_questions: openQuestions } : {}),
      };
      if (Object.keys(payload).length === 0) {
        throw new DomainError('validation_failed', '请至少提供一个要更新的字段（如 --title、--body、--body-file、--acceptance、--open-questions 或 --input-file）');
      }

      const result = await requireApiClient().updateRequirement(requirementId, payload);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

// ---- project 命令族扩展（多项目 + 当前目录单方面绑定） ----
project
  .command('create')
  .description('团队负责人或管理员创建项目，创建者自动成为项目负责人')
  .requiredOption('--name <name>', '项目名')
  .requiredOption('--team <team_code>', '所属团队编码')
  .action(async (opts: { name: string; team: string }) => {
    try {
      const result = await requireApiClient().createProject({ team_code: opts.team, name: opts.name });
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

project
  .command('list')
  .description('列出当前用户参与的项目及角色')
  .action(async () => {
    try {
      const result = await requireApiClient().listProjects(principalCode());
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

requirement
  .command('search')
  .description('在当前项目需求清单中检索需求项')
  .argument('<query>')
  .option('--project <project_code>', '项目编码；默认从当前目录绑定推断')
  .action(async (query: string, opts: { project?: string }) => {
    try {
      const result = await requireApiClient().listRequirements(await resolveProjectCode(opts.project), query);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (e) {
      printResult(failResult(e));
      process.exitCode = 1;
    }
  });

project
  .command('home')
  .description('查看或设置项目首页的项目说明与参与指引')
  .argument('[project_code]')
  .option('--overview <document_code>', '项目说明文档编码')
  .option('--guide <document_code>', '参与指引文档编码')
  .option('--clear-overview', '解除项目说明绑定')
  .option('--clear-guide', '解除参与指引绑定')
  .action(async (projectCodeArg: string | undefined, opts: {
    overview?: string; guide?: string; clearOverview?: boolean; clearGuide?: boolean;
  }) => {
    try {
      const projectCode = projectCodeArg ?? await resolveProjectCode();
      const body: Record<string, unknown> = {};
      if (opts.overview) body.overview_document_code = opts.overview;
      if (opts.guide) body.guide_document_code = opts.guide;
      if (opts.clearOverview) body.overview_document_code = null;
      if (opts.clearGuide) body.guide_document_code = null;
      const api = requireApiClient();
      const result = Object.keys(body).length > 0
        ? await api.updateProjectHome(projectCode, body)
        : await api.getProjectHome(projectCode);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

project
  .command('members')
  .description('列出项目成员（与团队成员分开管理）')
  .argument('<project_code>')
  .action(async (projectCode: string) => {
    try {
      const result = await requireApiClient().listProjectMembers(projectCode);
      printResult(result);
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

project
  .command('bind')
  .description('在本机绑定项目，不上传目录。先用 tsp project current 核对绑定。同项目同平台会复用，上级绑定和已登记的工作空间不能覆盖。')
  .argument('<project_code>')
  .option('--replace <old_project_code>', '仅在原绑定根目录显式切换普通绑定，旧项目编码必须匹配。切换前核对当前平台地址。')
  .action(async (projectCode: string, opts: { replace?: string }) => {
    try {
      const apiUrl = requireAuthApiUrl();
      const { bindProject } = await import('./project-binding.js');
      printResult({ ok: true, data: bindProject(process.cwd(), projectCode, apiUrl, { replace: opts.replace }) });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

project
  .command('current')
  .description('从当前目录向上查找最近的本机绑定，查看文件路径、项目、平台地址和工作空间编码')
  .action(async () => {
    try {
      const { identifyBoundProject } = await import('./project-binding.js');
      const current = identifyBoundProject(process.cwd());
      if (!current) throw new DomainError('project_binding_not_found', '未找到 .agent/bound-project.yaml。请在目标项目根目录执行 tsp project bind <project_code>。');
      printResult({ ok: true, data: current });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

async function remoteRepositories(projectCode: string) {
  return unwrapApiResult(await requireApiClient().listProjectRepositories(projectCode)) as Array<{
    repository_code: string;
    project_code: string;
    name: string;
    purpose: string | null;
    remote_url: string;
    default_branch: string | null;
    status: string;
  }>;
}

repository
  .command('list')
  .description('列出云端项目配置的代码仓库及本机检出状态')
  .option('--project <project_code>', '项目编码；默认从当前项目工作空间推断')
  .action(async (opts: { project?: string }) => {
    try {
      const projectCode = await resolveProjectCode(opts.project);
      const repositories = await remoteRepositories(projectCode);
      const { identifyBoundProject } = await import('./project-binding.js');
      const current = identifyBoundProject(process.cwd());
      if (current?.binding.project_code === projectCode) {
        const { localRepositoryStatus } = await import('./project-workspace.js');
        printResult({ ok: true, data: localRepositoryStatus(process.cwd(), repositories) });
      } else {
        printResult({ ok: true, data: repositories.map((item) => ({ ...item, checkout_status: 'workspace_not_bound', local_path: null, git_head: null, dirty: null })) });
      }
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

repository
  .command('clone')
  .description('按云端配置将一个项目代码仓库检出到当前项目工作空间')
  .argument('<repository_code>')
  .option('--to <path>', '目标目录；默认 code/<仓库名称>')
  .action(async (repositoryCode: string, opts: { to?: string }) => {
    try {
      const projectCode = await resolveProjectCode();
      const repositories = await remoteRepositories(projectCode);
      const selected = repositories.find((item) => item.repository_code === repositoryCode);
      if (!selected) throw new DomainError('repository_not_found', `当前项目未配置代码仓库：${repositoryCode}`);
      const { cloneRepository } = await import('./project-workspace.js');
      printResult({ ok: true, data: cloneRepository(process.cwd(), selected, opts.to) });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

repository
  .command('attach')
  .description('将已有本地 Git 仓库登记到当前项目工作空间')
  .argument('<repository_code>')
  .requiredOption('--dir <path>', '本地独立 Git 仓库根目录')
  .option('--remote <name>', '用于校验云端地址的 Git remote', 'origin')
  .action(async (repositoryCode: string, opts: { dir: string; remote: string }) => {
    try {
      const projectCode = await resolveProjectCode();
      const repositories = await remoteRepositories(projectCode);
      const selected = repositories.find((item) => item.repository_code === repositoryCode);
      if (!selected) throw new DomainError('repository_not_found', `当前项目未配置代码仓库：${repositoryCode}`);
      const { attachRepository } = await import('./project-workspace.js');
      printResult({ ok: true, data: attachRepository(process.cwd(), selected, opts.dir, opts.remote) });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

repository
  .command('status')
  .description('检查当前项目工作空间的全部云端仓库与本机 Git 状态')
  .action(async () => {
    try {
      const projectCode = await resolveProjectCode();
      const repositories = await remoteRepositories(projectCode);
      const { localRepositoryStatus } = await import('./project-workspace.js');
      printResult({ ok: true, data: localRepositoryStatus(process.cwd(), repositories) });
    } catch (error) {
      printResult(failResult(error));
      process.exitCode = 1;
    }
  });

registerDbCheckOrphans(program);
registerDoctorCommand(program, { printResult, failResult });
registerMemoryCommands(program, printResult);
registerAgentToolCommands(program, printResult);
registerDbPlanTenants(program);
registerAdminRecoveryCommands(program);
registerAuditCommands(program, requireApiClient);
registerHandoverCommands(program, task);
registerArchitectureCommands(program, { requireApiClient, resolveProjectCode, printResult, failResult });
registerTestingCommands(program, { requireApiClient, resolveProjectCode, printResult, failResult });
registerSkillCommands(program, { requireApiClient, requireAuthApiUrl, resolveProjectCode, printResult, failResult });
registerIntakeCommands(program, { requireApiClient, resolveProjectCode, printResult, failResult });
registerCodeUnderstandingCommands(program, { requireApiClient, resolveProjectCode, printResult, failResult });

// Server-local operation: never forwarded through the control-plane HTTP API.
program.command('db:migrate').description('在服务器本机应用数据库迁移').action(async () => {
  try {
    const { openDb, closeDb } = await import('@team-synergy/persistence');
    const db = await openDb();
    await closeDb(db);
    printResult({ ok: true, data: { migrated: true } });
  } catch {
    printResult({ ok: false, error: { code: 'migration_failed', message: '数据库迁移失败，请检查部署配置与数据库状态' } });
    process.exitCode = 1;
  }
});

function resolveCliArgv(): string[] {
  const raw = process.env.TSP_ARGV_JSON;
  delete process.env.TSP_ARGV_JSON;
  if (!raw || process.argv.length > 2) return process.argv;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DomainError('invalid_argv_envelope', 'TSP_ARGV_JSON 不是合法 JSON');
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new DomainError('invalid_argv_envelope', 'TSP_ARGV_JSON 必须是字符串数组');
  }
  return [process.argv[0] ?? process.execPath, process.argv[1] ?? 'tsp', ...parsed];
}

// ---- 机器模式 JSON 全覆盖（review 重要项 6） ----
try {
  const argv = resolveCliArgv();
  const showHelp = argv.length === 2 || (argv.length === 3 && argv[2] === 'tools');
  await program.parseAsync(showHelp ? [...argv, '--help'] : argv);
} catch (err) {
  const e = err as { code?: string; exitCode?: number };
  if (e.code === 'commander.helpDisplayed' || e.code === 'commander.version') {
    process.exitCode = 0; // help/version 已正常输出
  } else {
    printResult(failResult(err));
    process.exitCode = 1;
  }
} finally {
  flushCliTimingReport();
}
