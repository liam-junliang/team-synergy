import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ProfileSchema, PublicCodeSchema, type ProjectSkillManifest } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { z } from 'zod';
import { createApiClient, unwrapApiResult } from './api-client.js';
import { readInteractiveAuthConfig } from './auth-store.js';
import { normalizeApiUrl } from './device-identity.js';
import { configuredApiUrl, configuredDeviceToken, configuredPrincipalCode } from './env.js';
import { renderContextPackFromTask, type RemoteTaskShape } from './pack.js';
import { identifyBoundProject, resolveWorkspaceProjectCode } from './project-binding.js';
import { readRunSkillManifest, writeRunSkillContext } from './skill-context.js';
import { assertSkillPathAncestors } from './skill-sync.js';
import { loadTaskMaterials } from './task-materials.js';

const activeRun = z.object({
  run_code: PublicCodeSchema, workspace_code: PublicCodeSchema, principal_code: PublicCodeSchema,
  workspace_path: z.string().min(1), git_base: z.string().min(1), profile: ProfileSchema, status: z.literal('active'),
  base_snapshot: z.number().int().nonnegative(), execution_epoch: z.number().int().nonnegative(),
  continued_from_run_code: z.null().optional(), finished_at: z.null().optional(),
});

function session() {
  const stored = readInteractiveAuthConfig();
  const token = configuredDeviceToken() || stored?.device_token;
  const endpoint = configuredApiUrl() || stored?.api_url;
  if (!token || !endpoint) throw new DomainError('auth_not_logged_in', '恢复需要已登录的设备。请先用 tsp auth login 登录领取任务的账号。');
  const apiUrl = normalizeApiUrl(endpoint);
  if (stored && normalizeApiUrl(stored.api_url) !== apiUrl) {
    throw new DomainError('auth_profile_mismatch', '终端与登录档案的平台不同。请用 tsp auth status 核对账号和平台。');
  }
  return { apiUrl, token, actor: stored?.user_code || configuredPrincipalCode() };
}

function unavailable(task: string): never {
  throw new DomainError('task_recovery_unavailable', `无法确认原执行记录仍有效。请用 tsp task status ${task} 核对当前任务、执行记录和版本，保留原目录，不要重复领取。`);
}

// A replacement checkout can have exactly the same path, commit and project binding.
function trackDirectory(directory: string) {
  const initial = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  return () => {
    const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    return initial?.isDirectory() && current?.isDirectory() && current.dev === initial.dev && current.ino === initial.ino;
  };
}

/** Capture the selected checkout before the first remote read, including an inherited binding. */
export function createAttachmentCheck(root: string, runCode: string, apiUrl: string, gitBase: string, repoHead: (directory: string) => string) {
  const target = path.join(root, '.agent', 'runs', runCode);
  assertSkillPathAncestors(target);
  const sameCheckout = trackDirectory(root);
  const binding = identifyBoundProject(root);
  return (project: string) => {
    assertSkillPathAncestors(target);
    if (!sameCheckout()) {
      throw new DomainError('task_attachment_workspace_mismatch', '原 Git 工作目录已移动或更换。请核对 --workspace 指定的目录。本次未领取任务。');
    }
    if (lstatSync(target, { throwIfNoEntry: false })) {
      throw new DomainError('task_attachment_exists', '运行目录已存在，已保留其中的文件。请先核对执行记录。');
    }
    resolveWorkspaceProjectCode(root, project, apiUrl, 'attach', binding);
    if (repoHead(root) !== gitBase) {
      throw new DomainError('task_attachment_git_mismatch', 'Git 提交已经变化。请核对原工作目录与提交。本次未领取任务。');
    }
  };
}

/** Only reconstruct the missing local context of a shared checkout. Server paths are comparison data. */
export async function recoverTaskContext(taskCode: string, options: { runCode: string; workspace: string },
  repoHead: (directory: string) => string) {
  const { runCode } = options;
  if (!PublicCodeSchema.safeParse(taskCode).success || !PublicCodeSchema.safeParse(runCode).success || !options.workspace.trim()) {
    throw new DomainError('task_recovery_input_invalid', '请明确指定任务公开编码、原执行记录公开编码和本机工作目录。');
  }
  const root = path.resolve(options.workspace);
  const target = path.join(root, '.agent', 'runs', runCode);
  const login = session();
  const sameCheckout = trackDirectory(root);
  // Use this device credential for GETs only. Never renew a session or follow a redirect during recovery.
  const api = createApiClient({ baseUrl: login.apiUrl, deviceToken: login.token, redirect: 'error', requestTimeoutMs: 30_000 });
  const checkLocal = (project?: string, gitBase?: string) => {
    if (!isDeepStrictEqual(session(), login)) throw new DomainError('auth_profile_mismatch', '终端登录已变化，请用 tsp auth status 核对后重新恢复。');
    assertSkillPathAncestors(target);
    if (!sameCheckout() || existsSync(path.join(root, '.agent', 'workspace.yaml'))) {
      throw new DomainError('task_recovery_workspace_mismatch', '请指定原 task attach 使用的 Git 工作目录。独立工作树请保留原目录，核对执行记录后再处理。');
    }
    if (lstatSync(target, { throwIfNoEntry: false })) {
      throw new DomainError('task_recovery_exists', '该执行记录已有本机目录。请先查看其中的 project-state/brief.md 或检查已有文件，恢复不会覆盖它们。');
    }
    resolveWorkspaceProjectCode(root, project, login.apiUrl, 'recover');
    if (gitBase && repoHead(root) !== gitBase) {
      throw new DomainError('task_recovery_git_mismatch', '当前 Git 提交与领取时的基线不同。请核对原工作目录和提交，保留本机修改。');
    }
  };
  checkLocal();

  const inspect = async () => {
    const identity = unwrapApiResult(await api.whoami());
    if (identity?.status !== 'active' || identity.must_change_password || (login.actor && identity.user_code !== login.actor)) {
      throw new DomainError('task_recovery_owner_mismatch', '请用 tsp auth status 核对领取任务的账号和登录状态。');
    }
    const task = unwrapApiResult(await api.getTask(taskCode));
    const active = Array.isArray(task?.runs) ? task.runs.filter(run => run?.status === 'active') : [];
    const parsed = activeRun.safeParse(active[0]);
    if (active.length !== 1 || !parsed.success || parsed.data.run_code !== runCode || task.task_code !== taskCode
      || !PublicCodeSchema.safeParse(task.feature_code).success || typeof task.project_code !== 'string'
      || !PublicCodeSchema.safeParse(task.project_code).success || task.base_snapshot !== parsed.data.base_snapshot
      || task.execution_epoch !== parsed.data.execution_epoch) unavailable(taskCode);
    const run = parsed.data;
    if (run.principal_code !== identity.user_code) {
      throw new DomainError('task_recovery_owner_mismatch', '该执行记录属于其他账号。请用 tsp auth status 核对后切换到原账号。');
    }
    const verification = task.status === 'submitted' && run.profile === 'verifier';
    if (!verification && (task.status !== 'running' || task.profile !== run.profile || task.assignee_principal_code !== run.principal_code)) {
      unavailable(taskCode);
    }
    if (!path.isAbsolute(run.workspace_path) || path.relative(root, run.workspace_path) !== '') {
      throw new DomainError('task_recovery_workspace_mismatch', '所选目录与领取时的记录不符。请核对原工作目录，再用 --workspace 明确指定。');
    }
    checkLocal(task.project_code, run.git_base);
    return { task, project: task.project_code, run, verification };
  };

  const original = await inspect();
  const { project, run, verification, task } = original;
  const materials = await loadTaskMaterials(api, task, project);
  const manifest = await readRunSkillManifest(api, runCode, project);
  const latest = await inspect();
  if (latest.project !== project || latest.task.feature_code !== task.feature_code
    || latest.verification !== verification || !isDeepStrictEqual(latest.run, run)) unavailable(taskCode);

  const pack = publishAttachedContext({ ...task, code: taskCode, verification_run: verification } as RemoteTaskShape,
    { workspaceRoot: root, runCode, principalCode: run.principal_code }, materials, manifest, () => checkLocal(project, run.git_base));
  return { task_code: taskCode, project_code: project, run_code: runCode, workspace_code: run.workspace_code,
    workspace_root: root, status: task.status, verification_run: verification, execution_mode: 'external_shared',
    context_recovered: true, pack: pack.briefPath, skills_index: pack.skillsIndexPath,
    next: '请先阅读 pack 指向的 brief.md，继续使用原执行记录。' };
}

/** Both attach and recover publish a complete sibling directory, never a partially rendered Run. */
export function publishAttachedContext(task: RemoteTaskShape, input: { workspaceRoot: string; runCode: string; principalCode: string },
  materials: Awaited<ReturnType<typeof loadTaskMaterials>>, manifest: ProjectSkillManifest, checkLocal: () => void) {
  checkLocal();
  const target = path.join(input.workspaceRoot, '.agent', 'runs', input.runCode);
  const parent = path.dirname(target);
  // Do not recursively recreate a missing checkout.
  for (const directory of [path.dirname(parent), parent]) {
    try { mkdirSync(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(directory).isDirectory()) throw error;
    }
  }
  const stage = mkdtempSync(path.join(parent, '.recover-'));
  const ownStage = trackDirectory(stage);
  let published = false;
  try {
    const skills = writeRunSkillContext(stage, manifest);
    const finalPath = (file: string) => path.join(target, path.relative(stage, file));
    const pack = renderContextPackFromTask(task, {
      ...input, executionMode: 'external_shared',
      stateRoot: path.join(stage, 'project-state'), skillContext: { ...skills, directory: finalPath(skills.directory) },
    }, materials.projectDocument, materials.requirements, materials.handoff);
    checkLocal();
    if (!ownStage()) throw new DomainError('task_context_staging_changed', '临时目录已移动或更换。已停止发布，请先检查原工作目录。');
    renameSync(stage, target);
    published = true;
    return {
      ...pack, briefPath: finalPath(pack.briefPath), skillsIndexPath: finalPath(pack.skillsIndexPath),
      projectDocumentPath: finalPath(pack.projectDocumentPath), requirementsIndexPath: finalPath(pack.requirementsIndexPath),
      requirementDocumentPath: pack.requirementDocumentPath && finalPath(pack.requirementDocumentPath),
      designIndexPath: finalPath(pack.designIndexPath), designPrototypePaths: pack.designPrototypePaths.map(finalPath),
      designNotesPaths: pack.designNotesPaths.map(finalPath), handoffIndexPath: finalPath(pack.handoffIndexPath),
      handoffDocumentPaths: pack.handoffDocumentPaths.map(finalPath),
    };
  } finally {
    if (!published && ownStage()) rmSync(stage, { recursive: true });
  }
}
