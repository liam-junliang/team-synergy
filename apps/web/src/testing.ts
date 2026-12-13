import type { TestAssetContent, TestAssetDetail, TestCaseContent, TestCaseDetail, TestExecutionAsset, TestFile, TestExecutionInput, TestExecutionDetail, TestExecutionResult, TestExecutionResultInput } from './api';
import { ExperienceProposeInput } from '../../../packages/contracts/src/memory-experiences';
import type { ExperienceDraft } from './experienceApi';
import { ApiError } from './apiError';
import { webLink } from './webLink';
import { t } from './i18n';
import { isFullTestCommit, testGitRequirements } from '../../../packages/contracts/src/testing';
export const TEST_RESULT_LABELS = { not_run: '未执行', pass: '通过', fail: '失败', blocked: '阻塞', skipped: '已跳过' } as const;
export const TEST_PRIORITY_LABELS = { low: '低', medium: '中', high: '高', critical: '紧急' } as const;
export const TEST_METHOD_LABELS = { manual: '手工', automated: '自动化' } as const;
export const TEST_PURPOSE_LABELS = { guide: '测试说明', script: '测试脚本', data: '测试数据', environment: '测试环境', report: '测试报告' } as const;
export const TEST_STORAGE_LABELS = { markdown: 'Markdown', file: '文件', url: 'URL 链接', git: 'Git 仓库' } as const;
export function testCaseDraft(initial?: TestCaseContent): TestCaseContent {
  return initial ? { title: initial.title, summary: initial.summary, module_code: initial.module_code, requirement_codes: [...initial.requirement_codes], priority: initial.priority, method: initial.method, suite: initial.suite, tags: [...initial.tags], preconditions: initial.preconditions, steps: initial.steps.map(step => ({ ...step })), notes_markdown: initial.notes_markdown, asset_codes: [...initial.asset_codes] } : { title: '', summary: '', module_code: null, requirement_codes: [], priority: 'medium', method: 'manual', suite: '', tags: [], preconditions: '', steps: [{ action: '', expected: '' }], notes_markdown: '', asset_codes: [] };
}
export function testAssetDraft(initial?: TestAssetContent): TestAssetContent {
  return initial ? { title: initial.title, summary: initial.summary, purpose: initial.purpose, storage_kind: initial.storage_kind, content: initial.content, url: initial.url, file: initial.file ? { ...initial.file } : null, git: initial.git ? { ...initial.git } : null, module_code: initial.module_code, requirement_codes: [...initial.requirement_codes], tags: [...initial.tags] } : { title: '', summary: '', purpose: 'guide', storage_kind: 'markdown', content: '', url: null, file: null, git: null, module_code: null, requirement_codes: [], tags: [] };
}
export function testAssetWriteContent(draft: TestAssetContent): TestAssetContent {
  return { ...draft, url: draft.storage_kind === 'url' ? draft.url : null, file: draft.storage_kind === 'file' ? draft.file : null, git: draft.storage_kind === 'git' ? draft.git : null };
}

// A storage type and its payload are a single choice. Never combine a new
// file with an older URL or repository when resolving concurrent edits.
export function testAssetFields(draft: TestAssetContent) {
  const { storage_kind, file, url, git, ...fields } = testAssetWriteContent(draft);
  return { ...fields, source: { storage_kind, file, url, git } };
}

const commonLabels = { title: '标题', summary: '摘要', module_code: '功能模块', requirement_codes: '关联的需求', tags: '标签（逗号分隔）' };
export const TEST_CASE_FIELDS = {
  ...commonLabels, priority: '优先级', method: '测试方式', suite: '测试套件', preconditions: '前置条件',
  steps: '操作步骤与预期结果', notes_markdown: 'Markdown 说明', asset_codes: '关联测试资料',
};
export const TEST_ASSET_FIELDS = { ...commonLabels, source: '资料来源', content: 'Markdown 说明', purpose: '资料用途' };

export function describeTestField(key: string, value: unknown) {
  if (key === 'source') {
    const { storage_kind, file, url, git } = value as ReturnType<typeof testAssetFields>['source'];
    const type = t(TEST_STORAGE_LABELS[storage_kind]);
    if (file) return [type, file.file_name, file.mime_type, file.sha256].filter(Boolean).join('\n');
    if (git) return [type, git.repository_code, git.path, git.ref, git.commit, git.command, git.setup].filter(Boolean).join('\n');
    return url ? type + '\n' + url : type;
  }
  if (key === 'steps') return (value as TestCaseContent['steps']).map((step, i) =>
    (i + 1) + '. ' + step.action + '\n' + t('预期结果') + ' · ' + step.expected).join('\n');
  if (key === 'method') return t(TEST_METHOD_LABELS[value as TestCaseContent['method']]);
  if (key === 'priority') return t(TEST_PRIORITY_LABELS[value as TestCaseContent['priority']]);
  if (key === 'purpose') return t(TEST_PURPOSE_LABELS[value as TestAssetContent['purpose']]);
  return Array.isArray(value) ? value.join(' · ') : String(value ?? '');
}

export function isTestingRevisionConflict(error: unknown) {
  return error instanceof ApiError && (error.code === 'testing_revision_conflict' || error.status === 409);
}

export type ExecutionCase = Pick<TestCaseDetail, 'code' | 'project_code' | 'title'> & { revision: number };

// Use the complete, immutable case step and observation. Partial text cannot establish an outcome.
export function testExperienceDraft(execution: TestExecutionDetail, result: TestExecutionResult): ExperienceDraft | undefined {
  if (result.result !== 'pass' || result.is_outdated || result.case_revision !== result.snapshot.revision
    || result.snapshot.steps.length !== 1) return;
  const parsed = ExperienceProposeInput.safeParse({
    scope: 'project', eventId: 'preview', conditions: {
      system: execution.environment, version: execution.tested_version, symptom: result.snapshot.title,
    },
    recommendation: result.snapshot.steps[0]?.action, observation: result.actual_result,
    evidence: [{ kind: 'test_result', source: result.result_code, quote: result.actual_result }],
  });
  if (!parsed.success) return;
  const { conditions, observation, recommendation, evidence } = parsed.data;
  return { conditions, observation, recommendation, evidence };
}


export function caseResult(code: string, revision: number): TestExecutionResultInput {
  return { case_code: code, case_revision: revision, result: 'not_run', actual_result: '', notes: '', report_urls: [] };
}

export function testExecutionDraft(initialCase?: ExecutionCase): TestExecutionInput {
  return { title: initialCase?.title ?? '', environment: '', tested_version: '', commit_sha: '', source: 'manual', task_code: null,
    notes_markdown: '', asset_refs: [], results: initialCase ? [caseResult(initialCase.code, initialCase.revision)] : [] };
}
export function testCommitError(value?: string) {
  return value && !isFullTestCommit(value) ? t('请输入完整的 40 或 64 位十六进制 Commit。') : undefined;
}

export function testExecutionVersions(draft: TestExecutionInput, cases: (TestCaseDetail | undefined)[], assets: (TestAssetDetail | undefined)[]) {
  const snapshots = draft.results.map((item, i) => cases[i]?.revisions.find(row => row.revision === item.case_revision));
  const requiredAssets = new Set(snapshots.flatMap(item => item?.asset_codes ?? []));
  const assetSnapshots = draft.asset_refs?.map((ref, i) => assets[i]?.revisions.find(row => row.revision === ref.revision)) ?? [];
  const unavailable = snapshots.includes(undefined) || assetSnapshots.includes(undefined);
  const { commitRequired, mustPin } = testGitRequirements(assetSnapshots);
  const linked = new Set(draft.asset_refs?.map(ref => ref.asset_code));
  const missing = unavailable ? undefined : [...requiredAssets].find(code => !linked.has(code));
  const issue = unavailable ? t('所选用例或资料版本不可用，请重新选择。')
    : missing ? t('请为用例关联的资料选择本次实际使用的版本。')
    : mustPin ? t('本次涉及多个仓库，请为每份 Git 资料选择已固定 Commit 的版本。')
    : commitRequired && !draft.commit_sha ? t('选中的 Git 资料未固定版本，请填写实际 Commit。') : undefined;
  return { snapshots, assetSnapshots, requiredAssets, missing, commitRequired, mustPin, issue };
}
export { webLink as safeTestUrl };

export function testReportError(lines: string[] = []) {
  const links = lines.map(line => line.trim()).filter(Boolean);
  if (links.length > 30) return t('报告每次最多填写 30 个链接。');
  if (links.some(link => link.length > 512)) return t('每个报告链接最多 512 个字符。');
  if (links.some(link => !webLink(link))) return t('请填写不含账号和密码的 HTTP 或 HTTPS 链接。');
}

export function splitTestTags(value: string): string[] { return [...new Set(value.split(/[,，\n]/).map(tag => tag.trim()).filter(Boolean))]; }
export function testFileBytes(file: TestFile): Uint8Array<ArrayBuffer> { return Uint8Array.from(atob(file.content_base64), character => character.charCodeAt(0)); }
export function testFilePreview(file: TestFile | null): string | undefined {
  if (!file || file.size_bytes > 256 * 1024 || !(/^(text\/|application\/(json|xml|javascript|x-yaml))/.test(file.mime_type) || /\.(md|txt|json|ya?ml|[cm]?js|ts|py|sh|ps1|sql|csv|xml)$/i.test(file.file_name))) return;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(testFileBytes(file)); } catch { return; }
}
export async function readTestFile(file: File): Promise<TestFile> {
  if (file.size > 6 * 1024 * 1024) throw new Error('文件大小不能超过 6 MiB。');
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  // LAN HTTP may lack SubtleCrypto. The API always computes and validates the persisted digest.
  const digest = globalThis.crypto?.subtle ? await globalThis.crypto.subtle.digest('SHA-256', buffer) : null;
  return { file_name: file.name, mime_type: file.type || 'application/octet-stream', size_bytes: file.size, content_base64: btoa(binary), sha256: digest ? Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') : '' };
}
export function testExecutionFile(asset: TestExecutionAsset, detail: TestAssetDetail, projectCode?: string): TestFile | undefined {
  if (detail.code !== asset.asset_code || (projectCode && detail.project_code !== projectCode)) return;
  const file = detail.revisions.find(item => item.revision === asset.revision)?.file;
  return file && asset.snapshot.file && file.sha256 === asset.snapshot.file.sha256 ? file : undefined;
}
export function downloadTestFile(file: TestFile) {
  const url = URL.createObjectURL(new Blob([testFileBytes(file)], { type: 'application/octet-stream' }));
  const link = document.createElement('a'); link.href = url; link.download = file.file_name; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
