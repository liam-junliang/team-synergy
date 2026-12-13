import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DomainError } from '@team-synergy/domain';
import { identifyWorkspace } from '@team-synergy/integrations';
import { normalizeApiUrl } from './device-identity.js';

export interface BoundProject {
  schema_version?: number;
  project_code: string;
  project_workspace_code?: string;
  api_url: string;
  bound_at: string;
}

export interface IdentifiedBoundProject {
  path: string;
  binding: BoundProject;
}

function serialize(binding: BoundProject): string {
  return [
    ...(binding.schema_version ? [`schema_version: ${binding.schema_version}`] : []),
    `project_code: ${JSON.stringify(binding.project_code)}`,
    ...(binding.project_workspace_code ? [`project_workspace_code: ${JSON.stringify(binding.project_workspace_code)}`] : []),
    `api_url: ${JSON.stringify(binding.api_url)}`,
    `bound_at: ${JSON.stringify(binding.bound_at)}`,
    '',
  ].join('\n');
}

function parseScalar(value: string): string {
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      throw new DomainError('project_binding_invalid', 'bound-project.yaml 引号格式无效，请从备份恢复原绑定后重试');
    }
  }
  return value;
}

function parse(content: string): BoundProject {
  const values = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = line.indexOf(':');
    if (separator < 1) throw new DomainError('project_binding_invalid', 'bound-project.yaml 格式无效');
    values.set(line.slice(0, separator).trim(), parseScalar(line.slice(separator + 1).trim()));
  }
  // project_id 仅用于读取旧绑定文件；新文件只写 project_code。
  const projectCode = values.get('project_code') ?? values.get('project_id');
  const apiUrl = values.get('api_url');
  const boundAt = values.get('bound_at');
  if (!projectCode || !apiUrl || !boundAt || (values.get('schema_version') === '2' && !values.get('project_workspace_code'))) {
    throw new DomainError('project_binding_invalid', 'bound-project.yaml 缺少必要字段');
  }
  const schemaVersion = values.get('schema_version');
  const workspaceCode = values.get('project_workspace_code');
  return {
    ...(schemaVersion && Number.isInteger(Number(schemaVersion)) ? { schema_version: Number(schemaVersion) } : {}),
    project_code: projectCode,
    ...(workspaceCode ? { project_workspace_code: workspaceCode } : {}),
    api_url: apiUrl,
    bound_at: boundAt,
  };
}

type BindingOptions = { replace?: string; projectWorkspaceCode?: string; schemaVersion?: number };

function bindingPath(directory: string) {
  return path.resolve(directory, '.agent', 'bound-project.yaml');
}

function writableBindingPath(startDir: string) {
  const file = bindingPath(startDir);
  if (lstatSync(path.dirname(file), { throwIfNoEntry: false })?.isSymbolicLink() || lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new DomainError('project_binding_invalid', '请在独立目录中绑定项目，.agent 和绑定文件不能是符号链接或目录联接');
  }
  return file;
}

/** Validate the nearest existing binding for a workspace operation without offering to replace it. */
export function resolveWorkspaceProjectCode(directory: string, requested: string | undefined, apiUrl: string,
  operation: 'sync' | 'attach' | 'recover', initial?: IdentifiedBoundProject | null): string | undefined {
  const current = identifyBoundProject(directory);
  if (!current && operation === 'recover') {
    throw new DomainError('project_binding_not_found', '原工作目录尚未绑定。请用 tsp auth status 和 tsp project list 核对平台与项目，确认原目录后在其中执行 tsp project bind <project_code>，再重试恢复。');
  }
  const project = current?.binding.project_code ?? requested;
  const apiChanged = current && normalizeApiUrl(current.binding.api_url) !== normalizeApiUrl(apiUrl);
  const next = operation === 'sync' ? '，再加 --check 预览。' : operation === 'recover' ? '。未写入恢复资料。' : '。本次未领取任务。';
  if (current && (apiChanged || (requested && requested !== project))) {
    const reason = apiChanged ? '目标目录绑定了其他平台。请用 tsp auth status 核对登录平台。' : '目标目录绑定了其他项目。';
    throw new DomainError('project_binding_conflict',
      `${reason}请在目标目录运行 tsp project current 核对绑定，或用 --workspace 指定正确目录${next}`,
      { path: current.path, current_project_code: project, requested_project_code: requested, api_changed: apiChanged });
  }
  if (initial !== undefined && (initial?.path !== current?.path
    || initial?.binding.project_workspace_code !== current?.binding.project_workspace_code
    || initial?.binding.project_code !== current?.binding.project_code
    || (initial && current && normalizeApiUrl(initial.binding.api_url) !== normalizeApiUrl(current.binding.api_url)))) {
    throw new DomainError('project_binding_conflict', `目标目录的项目绑定已经变化。请在该目录运行 tsp project current 核对绑定${next}`);
  }
  const run = project && identifyWorkspace(directory);
  if (run && run.meta.project_code !== project) {
    const marker = path.join(run.workspaceRoot, '.agent', 'workspace.yaml');
    // identifyWorkspace also maps legacy internal project_id values to project_code.
    // Only an explicit public project_code in the marker proves a conflict.
    if (/^\s*project_code\s*:/m.test(readFileSync(marker, 'utf8'))) {
      throw new DomainError('project_binding_conflict',
        `目标目录属于其他项目的运行工作区。请在目标目录运行 tsp workspace identify 核对项目，或用 --workspace 指定正确目录${next}`,
        { path: marker, current_project_code: run.meta.project_code, requested_project_code: project, api_changed: false });
    }
  }
  return project;
}

/** A matching binding is reusable. Null means a new binding or an explicitly checked change. */
export function checkProjectBinding(startDir: string, projectCode: string, apiUrl: string, options: BindingOptions = {}): IdentifiedBoundProject | null {
  if (!projectCode.trim()) throw new DomainError('project_code_required', 'project_code 不能为空');
  if (!apiUrl) throw new DomainError('api_url_required', '绑定项目需要 TSP_API_URL 或已登录的 API 地址');
  const api = normalizeApiUrl(apiUrl);
  const file = writableBindingPath(startDir);
  const current = identifyBoundProject(startDir);
  if (!current) {
    if (options.replace !== undefined) throw new DomainError('project_binding_not_found', '未找到要替换的绑定。请用 tsp project current 核对目录，首次绑定无需 --replace。');
    return null;
  }
  const { project_code: old, project_workspace_code: workspaceCode } = current.binding;
  const sameApi = normalizeApiUrl(current.binding.api_url) === api;
  const same = old === projectCode && sameApi;
  const workspace = options.schemaVersion === 2 || Boolean(options.projectWorkspaceCode);
  const details = { path: current.path, current_project_code: old, requested_project_code: projectCode, api_changed: !sameApi };
  if (path.relative(file, current.path)) {
    if (same && !workspace && options.replace === undefined) return current;
    throw new DomainError('project_binding_inherited', '此目录沿用上级项目绑定。用 tsp project current 查看根目录，或在绑定范围外的独立目录操作。', details);
  }
  if (workspaceCode) {
    if (same && options.replace === undefined && (!options.projectWorkspaceCode || options.projectWorkspaceCode === workspaceCode)) return current;
    throw new DomainError('project_workspace_already_bound', '已登记的工作空间不能改绑。用 tsp project current 核对原绑定，其他项目请使用独立目录。', details);
  }
  if (same && (options.replace === undefined || options.replace === old)) return workspace ? null : current;
  if (options.replace === old && !workspace) return null;
  const code = (value: string, fallback: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value) ? value : fallback;
  const command = `tsp project bind ${code(projectCode, 'NEW_CODE')} --replace ${code(old, 'OLD_CODE')}`;
  throw new DomainError('project_binding_conflict', `${sameApi ? '项目编码与现有绑定不符' : '平台地址与现有绑定不符'}。请用 tsp project current 核对绑定。确认切换时在绑定根目录执行 ${command}，或使用独立目录。`, details);
}

/** Serialize local publication of project-specific files against a binding change. */
export function acquireProjectBindingLock(startDir: string) {
  const file = writableBindingPath(startDir);
  const pending = file + '.pending';
  try {
    writeFileSync(pending, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new DomainError('project_binding_busy', '另一个绑定或规范更新操作尚未结束。稍后用 tsp project current 核对后重试。若上次进程已退出，请先备份并移走残留的 .agent/bound-project.yaml.pending。');
  }
  return { file, pending, unlock: () => rmSync(pending, { force: true }) };
}

/** Keep an exclusive pending file until the complete binding is published by rename. */
export function reserveProjectBinding(startDir: string, projectCode: string, apiUrl: string, options: BindingOptions = {}) {
  const existing = checkProjectBinding(startDir, projectCode, apiUrl, options);
  if (existing) return { existing };
  mkdirSync(path.dirname(bindingPath(startDir)), { recursive: true });
  const { file, pending, unlock } = acquireProjectBindingLock(startDir);
  let published = false;
  const release = () => { if (!published) unlock(); };
  // A competing initializer may have published between preflight and the exclusive create.
  try {
    const current = checkProjectBinding(startDir, projectCode, apiUrl, options);
    if (current) { release(); return { existing: current }; }
  } catch (error) {
    release();
    throw error;
  }
  const publish = (projectWorkspaceCode?: string): IdentifiedBoundProject => {
    if (options.schemaVersion === 2 && !projectWorkspaceCode) throw new DomainError('project_workspace_registration_invalid', '云端未返回项目工作空间编码');
    const latest = checkProjectBinding(startDir, projectCode, apiUrl, { ...options, projectWorkspaceCode });
    if (latest) return latest;
    const binding: BoundProject = {
      ...(options.schemaVersion ? { schema_version: options.schemaVersion } : {}),
      project_code: projectCode,
      ...(projectWorkspaceCode ? { project_workspace_code: projectWorkspaceCode } : {}),
      api_url: normalizeApiUrl(apiUrl),
      bound_at: new Date().toISOString(),
    };
    writeFileSync(pending, serialize(binding), 'utf8');
    renameSync(pending, file);
    published = true;
    return { path: file, binding };
  };
  return { existing: null, publish, release };
}

export function bindProject(startDir: string, projectCode: string, apiUrl: string, options: BindingOptions = {}): IdentifiedBoundProject {
  const reservation = reserveProjectBinding(startDir, projectCode, apiUrl, options);
  if (reservation.existing) return reservation.existing;
  try { return reservation.publish(options.projectWorkspaceCode); }
  finally { reservation.release(); }
}

export function identifyBoundProject(startDir: string): IdentifiedBoundProject | null {
  let directory = path.resolve(startDir);
  while (true) {
    const file = bindingPath(directory);
    if (existsSync(file)) {
      return { path: file, binding: parse(readFileSync(file, 'utf8')) };
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}
