import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DomainError } from '@team-synergy/domain';
import { createApiClient } from './api-client.js';
import { acquireProjectBindingLock, identifyBoundProject } from './project-binding.js';
import { readProjectHome } from './task-materials.js';

type ApiClient = ReturnType<typeof createApiClient>;

export interface GuidanceDocument {
  document_code: string;
  title: string;
  summary: string;
  revision: number;
  snapshot: string;
  snapshot_saved?: boolean;
}

export interface GuidanceResult {
  project_code: string;
  workspace_root: string;
  generated_at: string;
  documents: GuidanceDocument[];
  code_repositories: string[];
  preserved_files: string[];
}

export interface GuidanceCheckDocument {
  document_code: string;
  title: string;
  local_revision: number | null;
  remote_revision: number;
  stale: boolean;
}

export interface GuidanceCheckResult {
  project_code: string;
  up_to_date: boolean;
  manifest_generated_at: string | null;
  documents: GuidanceCheckDocument[];
}

interface GuidanceOptions {
  dir?: string;
  api?: ApiClient;
}

interface ResolvedWorkspace {
  workspaceRoot: string;
  projectCode: string;
  apiUrl: string;
}


const snapshots = '.agent/project-standards';
const manifestName = `${snapshots}/manifest.json`;
const instructions = ['AGENTS.md', 'CLAUDE.md'];
interface GuidanceManifest {
  generated_at: string;
  project_code: string;
  api_url: string;
  standards_folder_code?: string;
  documents: GuidanceDocument[];
  generated_files?: Record<string, string>;
}

function digest(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function atomicWrite(file: string, content: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { flag: 'wx' });
  try { renameSync(temporary, file); }
  catch (error) { unlinkSync(temporary); throw error; }
}

function resolveWorkspace(dir?: string): ResolvedWorkspace {
  const identified = identifyBoundProject(path.resolve(dir ?? process.cwd()));
  if (!identified) {
    throw new DomainError('project_binding_not_found', '未找到 .agent/bound-project.yaml，请在工作区根目录执行');
  }
  const workspaceRoot = path.dirname(path.dirname(identified.path));
  for (const name of ['.agent', '.agent/bound-project.yaml', snapshots, manifestName, 'code']) {
    if (lstatSync(path.join(workspaceRoot, name), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new DomainError('guidance_path_invalid', `请先核对符号链接或目录联接 ${name}，未写入规范。`);
    }
  }
  return { workspaceRoot, projectCode: identified.binding.project_code, apiUrl: identified.binding.api_url };
}

function readManifest({ workspaceRoot, projectCode, apiUrl }: ResolvedWorkspace): GuidanceManifest | null {
  const file = path.join(workspaceRoot, manifestName);
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as GuidanceManifest;
    if (data.project_code === projectCode && data.api_url === apiUrl && typeof data.generated_at === 'string'
      && Array.isArray(data.documents) && data.documents.every(doc => typeof doc?.document_code === 'string' && Number.isInteger(doc.revision))) {
      return data;
    }
  } catch {
    // Preserve files we cannot identify as part of this project's previous export.
  }
  throw new DomainError('guidance_manifest_invalid', `请检查并备份 ${manifestName}。清单损坏或与项目绑定不符，未覆盖文件。`);
}

async function fetchStandards(api: ApiClient, projectCode: string) {
  // Home resolves the active standards subtree and pins each body to its revision in one request.
  const { standards: documents, standards_folder_code: folderCode } = await readProjectHome(api, projectCode, true);
  if (!documents.length) {
    if (!folderCode) throw new DomainError('standards_folder_missing', '项目规范目录不存在或不可读');
    throw new DomainError('standards_empty', '项目规范目录没有有效文档');
  }
  for (const document of documents) {
    if (!/^[A-Za-z0-9_-]+$/.test(document.document_code)) throw new DomainError('standard_code_invalid', '项目规范编码无效');
    if (!document.content?.trim()) throw new DomainError('standard_content_missing', `规范 ${document.document_code} 没有正文`);
  }
  return { folderCode, documents };
}

function renderAgents(input: {
  projectCode: string;
  apiUrl: string;
  generatedAt: string;
  entries: GuidanceDocument[];
  contents: Map<string, string>;
}): string {
  const lines: string[] = [
    '# Team Synergy workspace guidance',
    '',
    `> Generated from the platform project standards for project \`${input.projectCode}\`.`,
    `> Generated at ${input.generatedAt}. Platform API: ${input.apiUrl}.`,
    '',
    'This file is the agent entry point for this workspace. Read it before changing code or claiming work.',
    '',
    '## Workspace layout',
    '',
    '- `code/` - project repositories checked out for this member.',
    '- `work/` - drafts, notes, and collaboration artifacts.',
    '- `outbox/` - deliverables prepared for handover or review.',
    '- `.agent/` - local binding, run state, and generated standards snapshots (ignored by Git).',
    '',
    '## Mandatory workflow',
    '',
    '1. Check the binding with `tsp project current` and use the platform as the source of truth.',
    '2. Read the task details and acceptance criteria. Claim or attach the task before starting, then open the returned brief.md.',
    '3. Work in `code/` or in the checkout for the current Run. For a shared checkout, agree on file ownership first.',
    '4. Use `tsp task submit` for delivery. When `verification_run` is true, check the delivery independently and use `tsp task verify`.',
    '5. If a standard below is unclear, read its snapshot or run `tsp docs show <document_code>`.',
    '',
    '## Project standards',
    '',
    'The following snapshots were generated from the platform standards folder and are authoritative at generation time.',
    'Run `tsp workspace guidance --check` to check freshness. Review any preserved files before refreshing with `tsp workspace guidance`.',
    '',
  ];

  let index = 1;
  for (const entry of input.entries) {
    lines.push(
      `### ${index}. ${entry.title}`,
      '',
      `- document_code: \`${entry.document_code}\``,
      `- revision: \`${entry.revision}\``,
      entry.snapshot_saved === false
        ? `- Local file preserved. Read the official document with \`tsp docs show ${entry.document_code}\`.`
        : `- snapshot: \`${entry.snapshot}\``,
      '',
      input.contents.get(entry.document_code) ?? '',
      '',
    );
    index += 1;
  }

  lines.push(
    '## Refresh',
    '',
    'After changing project standards in the platform, run from the workspace root:',
    '',
    '```powershell',
    'tsp workspace guidance',
    'tsp workspace guidance --check',
    '```',
  );
  return lines.join('\n');
}

/** Git may track one of the two instruction files, even if the working copy is missing. */
function trackedFiles(directory: string): Set<string> {
  const result = spawnSync('git', ['ls-files', '-z', '--', ...instructions, snapshots], { cwd: directory, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 && existsSync(path.join(directory, '.git'))) {
    throw new DomainError('guidance_git_unavailable', `无法确认 Git 跟踪状态，保留现有文件。请检查 ${directory}`);
  }
  return new Set((result.stdout ?? '').split('\0').map(name => name.toLowerCase()));
}

function excludeGeneratedInstructions(repo: string, files: string[]): void {
  const exclude = path.join(repo, '.git', 'info', 'exclude');
  if (!files.length || !existsSync(path.dirname(exclude)) || lstatSync(exclude, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  const content = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  const lines = new Set(content.split(/\r?\n/));
  const missing = files.filter(file => !lines.has(file) && !lines.has('/' + file));
  if (missing.length) writeFileSync(exclude, [content.trimEnd(), ...missing.map(file => '/' + file), ''].join('\n'));
}

function matchesExport(file: string, hash?: string): boolean {
  return Boolean(hash && lstatSync(file, { throwIfNoEntry: false })?.isFile() && digest(readFileSync(file)) === hash);
}

export async function generateWorkspaceGuidance(options: GuidanceOptions = {}): Promise<GuidanceResult> {
  const resolved = resolveWorkspace(options.dir);
  const api = options.api ?? createApiClient({ baseUrl: resolved.apiUrl });
  const standards = await fetchStandards(api, resolved.projectCode);
  // Other agents can switch the project, stage files or finish their own refresh while HTTP is pending.
  const { unlock } = acquireProjectBindingLock(resolved.workspaceRoot);
  try {
    const current = resolveWorkspace(options.dir);
    if (current.workspaceRoot !== resolved.workspaceRoot || current.projectCode !== resolved.projectCode || current.apiUrl !== resolved.apiUrl) {
      throw new DomainError('guidance_workspace_changed', '等待期间项目绑定已更改，请用 tsp project current 核对项目后重试。');
    }
    return publishGuidance(current, standards);
  } finally {
    unlock();
  }
}

function publishGuidance(resolved: ResolvedWorkspace, { folderCode, documents }: Awaited<ReturnType<typeof fetchStandards>>): GuidanceResult {
  const { workspaceRoot, projectCode, apiUrl } = resolved;
  const previous = readManifest(resolved);
  const tracked = trackedFiles(workspaceRoot);
  if (tracked.has(manifestName)) throw new DomainError('guidance_manifest_invalid', '规范清单已纳入 Git 管理，未覆盖文件。');
  const generatedAt = new Date().toISOString();
  const preserved: string[] = [];
  const hashes: Record<string, string> = {};
  // Untracked files may be handwritten. Only refresh those matching the previous export byte for byte.
  function manage(name: string, content?: string, git = tracked, repo = '') {
    const key = repo ? `${repo}/${name}` : name;
    const file = path.join(workspaceRoot, key);
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (git.has(name.toLowerCase()) || (existing && !matchesExport(file, previous?.generated_files?.[key]))) {
      preserved.push(key);
      return false;
    }
    if (content === undefined) {
      if (existing) unlinkSync(file);
    } else {
      if (existing) atomicWrite(file, content);
      else writeFileSync(file, content, { flag: 'wx' });
      hashes[key] = digest(content);
    }
    return true;
  }

  mkdirSync(path.join(workspaceRoot, snapshots), { recursive: true });
  const entries = documents.map(({ document_code, title, summary, revision, content }) => {
    const snapshot = `${snapshots}/${document_code}.md`;
    const body = [
      `<!-- Generated from Team Synergy project standards. document_code: ${document_code}; revision: ${revision}; generated_at: ${generatedAt} -->`,
      `# ${title}`, '', summary, '', content,
    ].join('\n');
    return { document_code, title, summary, revision, snapshot, snapshot_saved: manage(snapshot, body) };
  });
  const current = new Set(entries.map(entry => entry.snapshot));
  // Never follow a path from the manifest or remove unrelated files in this directory.
  for (const name of readdirSync(path.join(workspaceRoot, snapshots))) {
    const key = `${snapshots}/${name}`;
    if (name.endsWith('.md') && !current.has(key) && previous?.generated_files?.[key]) manage(key);
  }
  const text = renderAgents({ projectCode, apiUrl, generatedAt, entries, contents: new Map(documents.map(doc => [doc.document_code, doc.content])) });
  for (const name of instructions) manage(name, text);

  const repos: string[] = [];
  const codeRoot = path.join(workspaceRoot, 'code');
  if (existsSync(codeRoot)) {
    for (const item of readdirSync(codeRoot, { withFileTypes: true })) {
      const directory = path.join(codeRoot, item.name);
      if (!item.isDirectory() || !existsSync(path.join(directory, '.git'))) continue;
      const repo = `code/${item.name}`;
      const git = trackedFiles(directory);
      const copy = ['# Team Synergy code checkout guidance', '',
        'Read the project standards in `../../.agent/project-standards/` from this checkout.', '', text].join('\n');
      excludeGeneratedInstructions(directory, instructions.filter(name => manage(name, copy, git, repo)));
      repos.push(repo);
    }
  }
  const manifest: GuidanceManifest = {
    generated_at: generatedAt, project_code: projectCode, api_url: apiUrl, standards_folder_code: folderCode,
    documents: entries, generated_files: hashes,
  };
  atomicWrite(path.join(workspaceRoot, manifestName), JSON.stringify(manifest, null, 2));
  return {
    project_code: projectCode, workspace_root: workspaceRoot, generated_at: generatedAt,
    documents: entries, code_repositories: repos, preserved_files: preserved,
  };
}

export async function checkWorkspaceGuidance(options: GuidanceOptions = {}): Promise<GuidanceCheckResult> {
  const resolved = resolveWorkspace(options.dir);
  const { documents } = await fetchStandards(options.api ?? createApiClient({ baseUrl: resolved.apiUrl }), resolved.projectCode);
  let manifest: GuidanceManifest | null;
  try { manifest = readManifest(resolved); }
  catch { manifest = null; }
  const local = new Map(manifest?.documents.map(entry => [entry.document_code, entry.revision]));
  const checks = documents.map(({ document_code, title, revision }) => {
    const key = `${snapshots}/${document_code}.md`;
    const localRevision = matchesExport(path.join(resolved.workspaceRoot, key), manifest?.generated_files?.[key])
      ? local.get(document_code) ?? null : null;
    return { document_code, title, local_revision: localRevision, remote_revision: revision, stale: localRevision !== revision };
  });
  return {
    project_code: resolved.projectCode,
    up_to_date: local.size === documents.length && checks.every(item => !item.stale),
    manifest_generated_at: manifest?.generated_at ?? null,
    documents: checks,
  };
}
