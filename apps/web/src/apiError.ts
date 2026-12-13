import { isPublicCode } from '../../../packages/contracts/src/public-code.ts';
import { getLocale } from './i18n.ts';

// Translate stable service error codes, never arbitrary server/user-provided prose.
const chineseErrors: Record<string, string> = {
  memory_experience_duplicate: '已有相同条件与建议的经验，请先核对再追加证据。',
  memory_experience_revision_conflict: '经验已变化，请重新核对当前修订。',
  memory_experience_evidence_invalid: '请核对原始证据的编号和原文。测试结果需要对应当前用例版本和实际执行条件。',
  memory_experience_evidence_limit: '证据数量已达上限。请联系项目负责人整理现有证据。',
  memory_experience_unavailable: '这条经验已不可用，请核对项目和访问权限。',
  experience_scope_mismatch: '经验与所选范围不一致。',
  memory_experience_event_conflict: '写入请求已变化。请核对现有记录后再试。',
  architecture_document_revision_not_found: '找不到此版本，请从版本记录中重新选择。',
  architecture_document_revision_invalid: '架构图版本号无效，请从版本记录中重新选择。',
  project_document_not_found: '文档不存在，请从文档库重新选择。',
  project_document_revision_not_found: '找不到此版本，请从版本记录中重新选择。',
  project_document_revision_invalid: '文档版本号无效，请从版本记录中重新选择。',
  document_revision_mismatch: '读取到的版本与选择不一致。请返回当前版本，重新打开版本记录。',
  unauthorized: '登录失败或会话已过期，请重新登录。',
  internal_error: '服务出错，请稍后重试。',
  module_archived: '所选模块已归档，请选择其他模块或清空模块。',
  design_prototype_revision_conflict: '原型已有新版本，请核对后合并修改。',
  design_prototype_revision_invalid: '原型版本号无效，请重新读取当前版本。',
  project_document_folder_cycle: '请将文件夹移到其他位置，不能移入自身或下级目录。',
  project_document_folder_duplicate: '同级目录已有此名称，请换一个文件夹名称。',
  project_document_folder_not_found: '找不到该目录，请刷新后重新选择。',
  module_has_active_features: '请先归档模块下的功能，或将这些功能移到其他模块。',
  module_not_found: '找不到该模块，请刷新后重新选择。',
  milestone_completion_blocked: '请先创建里程碑并关联至少一项未归档的功能。所有未归档功能均已交付后，才能完成里程碑。',
  milestone_owner_invalid: '里程碑负责人必须是项目成员，请重新选择。',
  phase_not_found: '找不到该阶段，请刷新项目计划并重新选择。',
  project_document_revision_conflict: '文档已有新版本。你的修改已保留，请核对最新正文再继续。',
  testing_defect_changed: '缺陷状态已变化，请重新选择并核对后再关联。',
  defect_feature_archived: '所选功能已归档，请刷新并选择一个可用功能。',
  defect_transition_invalid: '缺陷状态或修复轮次已变化，请刷新后核对最新进展。',
  defect_forbidden: '只有项目负责人或管理员可以执行此操作。',
  fix_task_required: '请创建或选择本轮可用的修复任务。',
  fix_task_not_completed: '本轮至少有一个修复任务通过验收后，才能进入回归。',
  task_document_revision_conflict: '同一份文档关联了多个版本，请先核对任务的来源文档。',
  context_source_missing: '任务所需的资料已不可用，请核对关联的需求、文档和基线。',
  requirement_document_revision_not_found: '找不到该版本，请核对文档及版本号。',
  requirement_document_revision_conflict: '文档已有新版本。你的修改已保留，请核对最新正文再继续。',
  csrf_invalid: '会话安全校验失败，请刷新后重试。',
  csrf_origin_invalid: '请求来源无效，请从平台页面重新登录。',
  web_auth_https_required: '浏览器登录需要安全连接，请使用 HTTPS。',
  login_security_invalid: '登录安全查询参数无效。',
  request_body_too_large: '请求内容超过大小限制，请缩小后重试。',
  metrics_unavailable: '运行指标暂不可用，请稍后重试。',
  audit_export_failed: '审计导出失败，请检查管理员身份与服务连接。',
  bootstrap_config_invalid: '管理员临时口令有效期配置无效，请联系运维人员。',
  admin_recovery_invalid: '管理员恢复参数无效。',
  admin_recovery_forbidden: '仅可恢复有效的平台管理员。',
  admin_recovery_failed: '管理员恢复失败，请联系运维人员。',
  admin_recovery_not_enabled: '请在受控服务器安装中启用本机恢复。',
  admin_recovery_stdin_required: '请通过安全管道提供临时口令。',
  admin_recovery_terminal_required: '随机临时口令需要真实终端。',
  admin_recovery_unavailable: '当前安装不提供服务器本机恢复。',
  api_bad_response: '服务返回的分页数据无效，请刷新后重试。',
  validation_failed: '请求参数无效，请检查输入后重试。',
  slow_down: '请求过多，请稍后重试。',
  intake_invalid: '请检查候选格式、代码指纹、项目关联与大小限制；可在本机运行 tsp intake validate 获取具体诊断。',
  intake_conflict: '批次、关联目标或请求标识与当前状态冲突。请重新读取批次，核对已完成项后重新审阅。',
  intake_forbidden: '当前项目权限不允许此接入操作；审阅与发布需要项目负责人或管理员权限。',
  intake_not_found: '当前项目中没有可访问的接入批次。',
};
const englishErrors: Record<string, string> = {
  memory_experience_duplicate: 'An experience already covers these conditions and recommendation. Review it before adding evidence.',
  memory_experience_revision_conflict: 'This experience changed. Review the latest revision.',
  memory_experience_evidence_invalid: 'Check the source ID and quote. A test result must match the current case revision and the actual test conditions.',
  memory_experience_evidence_limit: 'The evidence limit has been reached. Ask a project owner to review the existing evidence.',
  memory_experience_unavailable: 'This experience is unavailable. Check the project and your access.',
  experience_scope_mismatch: 'This experience does not match the selected scope.',
  memory_experience_event_conflict: 'The request has changed. Check the saved record before retrying.',
  repository_remote_duplicate: 'This repository is already registered. Check the project repository list.',
  repository_remote_invalid: 'Enter an HTTPS, SSH, Git, or SCP-style repository address without spaces.',
  repository_remote_contains_credentials: 'Remove credentials, query parameters and fragments from the repository address.',
  repository_name_required: 'Enter a repository name.',
  repository_revision_conflict: 'This repository changed. Refresh and review its details before continuing.',
  repository_revision_invalid: 'The repository version is invalid. Refresh and try again.',
  repository_mismatch: 'This repository does not match the current project. Sync again.',
  architecture_document_revision_not_found: 'This version is unavailable. Choose another from version history.',
  architecture_document_revision_invalid: 'Invalid diagram version. Choose a version from the history.',
  project_document_not_found: 'Document unavailable. Choose one from the library.',
  project_document_revision_not_found: 'This version is unavailable. Choose another from version history.',
  project_document_revision_invalid: 'Invalid document version. Choose a version from the history.',
  document_revision_mismatch: 'The response did not match the selected version. Return to the current version and reopen the history.',
  module_archived: 'This module is archived. Select a different module or clear the selection.',
  design_prototype_revision_conflict: 'A newer prototype version is available. Review it before merging your changes.',
  design_prototype_revision_invalid: 'Invalid prototype version. Reload the current version.',
  project_document_folder_cycle: 'Choose a parent outside this folder and its subfolders.',
  project_document_folder_duplicate: 'A folder with this name already exists here. Choose a different name.',
  project_document_folder_not_found: 'This folder is unavailable. Refresh and select another folder.',
  module_has_active_features: 'Archive the remaining features or move them out of this module first.',
  module_not_found: 'This module is unavailable. Refresh and choose another module.',
  milestone_completion_blocked: 'Create the milestone and link at least one unarchived feature. Deliver all unarchived features before marking the milestone complete.',
  milestone_owner_invalid: 'Choose a project member as the milestone owner.',
  phase_not_found: 'This phase is unavailable. Refresh the project plan and select a phase.',
  project_document_revision_conflict: 'A newer document version is available. Your changes are still here. Review the latest text before continuing.',
  memory_source_mismatch: 'This memory does not match the selected record. Reload the details.',
  task_document_revision_conflict: 'This task references different versions of one document. Check its linked documents first.',
  context_source_missing: 'Required task material is unavailable. Check the linked requirements, documents and baselines.',
  requirement_document_revision_not_found: 'This version was not found. Check the document and version number.',
  requirement_document_revision_conflict: 'A newer version is available. Your changes are still here. Review the latest text before continuing.',
  csrf_invalid: 'Session security validation failed. Refresh and try again.',
  csrf_origin_invalid: 'Invalid request origin. Sign in from the platform page.',
  web_auth_https_required: 'Browser sign-in requires a secure HTTPS connection.',
  login_security_invalid: 'Invalid login security query parameters.',
  request_body_too_large: 'The request exceeds the size limit. Reduce it and try again.',
  metrics_unavailable: 'Operational metrics are temporarily unavailable.',
  audit_export_failed: 'Audit export failed. Check administrator access and connectivity.',
  bootstrap_config_invalid: 'The administrator credential lifetime configuration is invalid.',
  admin_recovery_invalid: 'Administrator recovery parameters are invalid.',
  admin_recovery_forbidden: 'Only an active platform administrator can be recovered.',
  admin_recovery_failed: 'Administrator recovery failed. Contact your operator.',
  admin_recovery_not_enabled: 'Enable local recovery in a controlled server installation.',
  admin_recovery_stdin_required: 'Provide the temporary password through a secure pipe.',
  admin_recovery_terminal_required: 'A generated temporary password requires a terminal.',
  admin_recovery_unavailable: 'This installation does not provide server-local recovery.',
  api_bad_response: 'The service returned an invalid page. Reload and try again.',
  validation_failed: 'Check the request parameters and try again.',
  unauthorized: 'Sign-in failed or your session has expired. Please sign in again.',
  auth_credentials_invalid: 'Incorrect account or password.',
  auth_token_invalid: 'Your session has expired. Please sign in again.',
  auth_user_disabled: 'This account is disabled.',
  auth_device_limit_reached: 'Device limit reached. Revoke an unused device and try again.',
  authorization_pending: 'This request is waiting for browser approval.',
  slow_down: 'Too many checks. Wait a moment before trying again.',
  expired_token: 'This authorization request has expired. Start sign-in again in your terminal.',
  access_denied: 'This authorization request was denied.',
  auth_password_invalid: 'The password does not meet the requirements.',
  password_change_required: 'Change your password to continue.',
  user_account_exists: 'This account already exists.',
  user_system_admin_protected: 'This system administrator account is protected.',
  user_deleted: 'Deleted accounts and accounts being closed cannot be restored.',
  settings_url_invalid: 'Enter an HTTPS URL without credentials, query parameters or fragments. HTTP is allowed only for loopback addresses. The Web URL must not include a path.',
  settings_input_invalid: 'Provide both public URLs and the current settings revision.',
  settings_revision_conflict: 'Settings have changed. Reload them before saving again.',
  settings_forbidden: 'Only system administrators can manage these settings.',
  admin_forbidden: 'Only active system administrators can access this console.',
  admin_input_invalid: 'Check the name, status and reason for this change.',
  admin_query_invalid: 'Check the search, filters and pagination parameters.',
  admin_revision_conflict: 'This project has changed. Close the editor, refresh the list and try again.',
  project_has_active_runs: 'This project has running or pending handover tasks. Complete the handovers or stop the runs before archiving it.',
  team_owner_removal_requires_demotion: 'Change this owner’s role before removing them.',
  project_archived: 'This project is archived and cannot be changed.',
  project_document_folder_system: 'System folders cannot be renamed, moved, deleted, or contain subfolders.',
  project_document_folder_read_only: 'This system folder is managed by its source workspace.',
  project_document_source_read_only: 'Edit this document through its source workspace.',
  project_home_standards_managed: 'Manage project standards in the Project standards folder.',
  architecture_document_revision_conflict: 'A newer diagram version exists. Reload it before saving your changes.',
  testing_revision_conflict: 'A newer test version exists. Reload it and merge your changes before saving.',
  testing_defect_changed: 'The defect status has changed. Select the defect again and check its status before linking.',
  defect_feature_archived: 'This feature was archived. Refresh the feature list and select an available feature.',
  testing_defect_conflict: 'This test result already has a linked defect. Reload the execution record.',
  testing_invalid: 'Check the test content, referenced versions, file details, and required execution fields.',
  intake_invalid: 'Check the candidate format, source fingerprints, project references and size limits. Run tsp intake validate for local diagnostics.',
  intake_conflict: 'The batch, target or request identifier conflicts with the current state. Reload the batch, check completed items and review the plan again.',
  intake_forbidden: 'Your current project permissions do not allow this intake action. Only project owners and admins can review and publish candidates.',
  intake_not_found: 'This intake batch is not available in the current project.',
  snapshot_conflict: 'This record has changed. Reload it and try again.',
  base_snapshot_conflict: 'This record has changed. Reload it and try again.',
  conflict: 'The request conflicts with the current state. Refresh and try again.',
  invalid_transition: 'This status change is not allowed from the current state.',
  transition_invalid: 'This status change is not allowed from the current state.',
  task_contract_locked: 'This task has started. Its contract can no longer be edited.',
  acceptance_required: 'Add acceptance criteria before continuing.',
  requirement_tasks_incomplete: 'Complete the linked tasks before continuing.',
  requirement_tasks_required: 'Link delivery tasks before continuing.',
  requirement_questions_unresolved: 'Resolve the open questions before continuing.',
  feature_schedule_outside_milestone: 'Feature dates must fall within the milestone dates.',
  milestone_feature_schedule_conflict: 'Milestone dates conflict with linked feature dates.',
  milestone_date_range_invalid: 'Check the milestone start and end dates.',
  defect_transition_invalid: 'The defect status or repair round changed. Refresh to check the latest progress.',
  defect_forbidden: 'Only a project owner or administrator can perform this action.',
  fix_task_required: 'Create or choose an active fix task for this round.',
  fix_task_not_completed: 'Verify at least one fix task from this round before retesting.',
  design_prototype_file_too_large: 'The uploaded file exceeds the size limit.',
  design_prototype_url_invalid: 'Enter a valid HTTP or HTTPS URL.',
  design_prototype_file_required: 'Select a file to upload.',
  architecture_document_source_invalid: 'The diagram source is invalid. Check its syntax.',
  architecture_document_image_invalid: 'Choose a supported image file.',
  architecture_document_preview_invalid: 'The diagram preview is invalid.',
  handover_version_conflict: 'This handover has changed. Reload it before continuing.',
  handover_expired: 'This handover has expired.',
  handover_not_ready: 'This handover is not ready to be accepted.',
  handover_stop_required: 'Stop the active execution before handing over.',
  internal_error: 'The service encountered an error. Please try again.',
};

/** Preserve the original details for diagnostics while UI messages follow the current language. */
export class ApiError extends Error {
  readonly code: string;
  readonly originalMessage: string;
  readonly status: number;

  readonly existingExperience?: string;

  constructor(code: string, message: string, status: number, details?: unknown) {
    super();
    this.name = 'ApiError';
    this.code = code;
    this.originalMessage = message;
    this.status = status;
    if (code === 'memory_experience_duplicate' && status === 409 && details && typeof details === 'object'
      && 'experience' in details && isPublicCode(details.experience)) this.existingExperience = details.experience;
    Object.defineProperty(this, 'message', { configurable: true, get: () => `${this.code}: ${this.displayMessage}` });
  }

  get displayMessage(): string {
    const english = getLocale() === 'en-US';
    const known = english ? englishErrors : chineseErrors;
    if (Object.hasOwn(known, this.code)) return known[this.code];
    if (english && /(?:^|_)forbidden$/.test(this.code)) return 'You do not have permission to perform this action.';
    if (english && /(?:^|_)not_found$/.test(this.code)) return 'The requested resource was not found.';
    return this.originalMessage;
  }
}

export function connectionFailed(error: unknown) {
  if (error instanceof TypeError) return /^(?:Failed to fetch|fetch failed|Load failed|NetworkError\b)/i.test(error.message);
  return error instanceof ApiError && (error.status === 408 || error.status >= 500) &&
    ['unavailable', 'service_unavailable', 'http_error', 'internal_error', 'request_timeout'].includes(error.code);
}

export function userFacingError(error: unknown, operation: 'read' | 'write' = 'read'): string {
  const english = getLocale() === 'en-US';
  if (connectionFailed(error)) {
    if (operation === 'write') return english
      ? 'We could not confirm the result. Check whether the change took effect before retrying.'
      : '暂时无法确认操作结果。请先核对修改是否已生效，再决定是否重试。';
    return english ? 'The service is unavailable. Check your connection and try again.' : '暂时无法连接服务，请检查网络后重试。';
  }
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : String(error);
  if (error.status === 403 && (error.code === 'http_error' || (!english && /(?:^|_)forbidden$/.test(error.code)
    && !Object.hasOwn(chineseErrors, error.code) && !/[\u4e00-\u9fff]/.test(error.originalMessage)))) {
    return english ? 'You do not have permission to perform this action.' : '当前账号没有操作权限，请确认登录身份和项目权限。';
  }
  return error.displayMessage;
}
