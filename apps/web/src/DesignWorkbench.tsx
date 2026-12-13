import { useProjectAccess } from './useProjectAccess';
import { Field, WorkbenchError, WorkbenchLoading } from './WorkspaceFeedback';
import { t, getLocale, formatRevisionSummary } from './i18n.ts';
import { useLocale } from './useLocale';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { DialogLayer } from './DialogLayer';
import { DocumentDirectory } from './DocumentDirectory';
import { DraftChanges } from './DraftChanges';
import { sameDraftValue } from './draftFields';
import { useDraftGuard } from './useDraftGuard';
import { ApiError } from './apiError';
import { projectReadErrors, ProjectFormControls, ProjectSyncBoundary, transientTaskError, useProjectReadPaused } from './taskRefresh';
import {
  createDesignPrototype,
  getDesignPrototype,
  getDesignPrototypeFile,
  listDesignPrototypes,
  listRequirements,
  normalizeDesignPrototype,
  reviseDesignPrototype,
  type DesignPrototypeDetail,
  type DesignPrototypeInput,
  type DesignPrototypeKind,
  type DesignPrototypeStatus,
  type DesignPrototypeSummary,
  type Requirement,
} from './api';
import { useProjectDisplayNames } from './ProjectDisplayNames';
import { designWorkspacePath, requirementWorkspacePath } from './workspaceRouting';
import { navigateWorkspace } from './workspaceNavigation';
import { MarkdownDocument } from './MarkdownDocument';
import { visualPrototypeHtml } from './designPrototypeExample';

const STATUS_META: Record<DesignPrototypeStatus, { label: string; className: string }> = {
  draft: { label: '草稿', className: 'bg-amber-50 text-amber-700 ring-amber-200' },
  ready: { label: '可供开发', className: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  archived: { label: '已归档', className: 'bg-slate-100 text-slate-500 ring-slate-200' },
};

const PREVIEW_SIZE_PRESETS = [
  { value: 'fit', label: '适应画布', width: null, height: 620 },
  { value: '1440x900', label: '1440 × 900', width: 1440, height: 900 },
  { value: '1024x768', label: '1024 × 768', width: 1024, height: 768 },
  { value: '768x1024', label: '768 × 1024', width: 768, height: 1024 },
  { value: '390x844', label: '390 × 844', width: 390, height: 844 },
] as const;

type PreviewSize = (typeof PREVIEW_SIZE_PRESETS)[number]['value'] | 'custom';

const IMAGE_PROTOTYPE_MARKER = '<meta name="acp-prototype-kind" content="image">';
const CONTENT_LABELS: Record<DesignPrototypeKind, string> = { html: 'HTML', image: '图片', url: 'URL 链接', file: '特殊文件' };

export function designContentKind(detail: Pick<DesignPrototypeDetail, 'content_kind' | 'html_content'>): DesignPrototypeKind {
  if ((!detail.content_kind || detail.content_kind === 'html') && imagePrototypeFromHtml(detail.html_content)) return 'image';
  return detail.content_kind ?? 'html';
}

export function designExternalUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

type PrototypeFile = { name: string; mimeType: string; size: number | null; hash?: string; base64?: string };
type PrototypeContent =
  | { kind: 'html'; html: string }
  | { kind: 'image'; html: string; alt: string }
  | { kind: 'url'; url: string }
  | { kind: 'file'; file: PrototypeFile | null };
type PrototypeFields = Pick<DesignPrototypeInput, 'title' | 'summary' | 'status' | 'notes_markdown' | 'requirement_codes'> & {
  content: PrototypeContent;
};
const designLabels = {
  title: '设计方案名称', summary: '设计范围', status: '状态', requirement_codes: '关联的需求', content: '设计资料', notes_markdown: '配套设计说明',
};

// Only the active source belongs to the revision. A file reference identifies bytes on the server, never an upload.
function prototypeContent(kind: DesignPrototypeKind, detail?: DesignPrototypeDetail): PrototypeContent {
  switch (kind) {
    case 'file': return { kind, file: detail?.file_name ? {
      name: detail.file_name, mimeType: detail.file_mime_type || 'application/octet-stream', size: detail.file_size,
      hash: detail.file_sha256 || `r${detail.current_revision}`,
    } : null };
    case 'url': return { kind, url: detail?.external_url ?? '' };
    case 'image': return { kind, html: detail?.html_content ?? '', alt: imagePrototypeFromHtml(detail?.html_content ?? '')?.alt ?? detail?.title ?? t("设计原型图片") };
    case 'html': return { kind, html: detail?.html_content ?? '' };
  }
}

function prototypeFields(detail?: DesignPrototypeDetail): PrototypeFields {
  return {
    title: detail?.title ?? t("产品界面与交互方案"),
    summary: detail?.summary ?? t("展示核心页面、界面状态和用户操作反馈。"),
    status: detail?.status ?? 'draft',
    requirement_codes: detail?.linked_requirements.map(item => item.requirement_code) ?? [],
    content: detail ? prototypeContent(designContentKind(detail), detail) : { kind: 'html', html: visualPrototypeHtml(getLocale()) },
    notes_markdown: detail?.notes_markdown ?? t(DEFAULT_DESIGN_NOTES),
  };
}

function formatDesignField(key: keyof PrototypeFields, value: PrototypeFields[keyof PrototypeFields]) {
  if (Array.isArray(value)) return value.join(' → ');
  if (typeof value === 'string') return key === 'status' ? t(STATUS_META[value as DesignPrototypeStatus].label) : value;
  const kind = t(CONTENT_LABELS[value.kind]);
  switch (value.kind) {
    case 'file': return value.file
      ? [kind, value.file.name, formatFileSize(value.file.size), value.file.mimeType, value.file.hash?.slice(0, 12)].filter(Boolean).join(' · ')
      : kind;
    case 'url': return `${kind} · ${value.url}`;
    case 'image': return `${kind} · ${value.alt} · ${formatFileSize(value.html.length)}`;
    case 'html': return `${kind} · ${t("{0} 字符", { 0: value.html.length })}\n${value.html.slice(0, 480)}${value.html.length > 480 ? '…' : ''}`;
  }
}

function designInput({ content, ...fields }: PrototypeFields, revision?: number, changeSummary?: string): DesignPrototypeInput {
  const image = content.kind === 'image' && imagePrototypeFromHtml(content.html);
  return {
    ...fields, content_kind: content.kind,
    html_content: content.kind === 'image' && image && image.alt !== content.alt
      ? createImagePrototypeHtml(image.dataUrl, content.alt || fields.title) : 'html' in content ? content.html : '',
    ...(content.kind === 'url' ? { external_url: designExternalUrl(content.url) ?? undefined } : {}),
    ...(content.kind === 'file' && content.file ? {
      file_name: content.file.name, file_mime_type: content.file.mimeType,
      ...(content.file.base64 === undefined ? {} : { file_content_base64: content.file.base64 }),
    } : {}),
    ...(revision === undefined ? {} : { base_revision: revision, change_summary: changeSummary }),
  };
}

export function designNotesRevision(detail: DesignPrototypeDetail, notes: string): DesignPrototypeInput {
  return designInput({ ...prototypeFields(detail), notes_markdown: notes }, detail.current_revision, t("更新配套设计说明"));
}

function designConflict(error: unknown) {
  return error instanceof ApiError && error.code === 'design_prototype_revision_conflict';
}

function formatFileSize(bytes: number | null | undefined): string {
  if (bytes == null) return t("大小未知");
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`;
}

export function designUploadError(kind: DesignPrototypeKind, file: Pick<File, 'size' | 'type'>): string | null {
  if (kind === 'image' && !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) return t("支持 PNG、JPEG、WebP 或 GIF 图片");
  const limit = kind === 'image' ? 4 : kind === 'file' ? 20 : 6;
  return file.size > limit * 1024 * 1024 ? t("{0}不能超过 {1} MiB", { "0": t(CONTENT_LABELS[kind]), "1": limit }) : null;
}

export async function readPrototypeFile(kind: Exclude<DesignPrototypeKind, 'url'>, file: File): Promise<PrototypeContent> {
  const invalid = designUploadError(kind, file);
  if (invalid) throw new Error(invalid);
  if (kind === 'html') return { kind, html: await file.text() };
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error(t("文件读取失败")));
    reader.onerror = () => reject(reader.error ?? new Error(t("文件读取失败")));
    reader.onabort = () => reject(new Error(t("文件读取已取消")));
    reader.readAsDataURL(file);
  });
  if (kind === 'image') {
    const alt = file.name.replace(/\.(?:png|jpe?g|webp|gif)$/i, '');
    return { kind, html: createImagePrototypeHtml(dataUrl, alt), alt };
  }
  return { kind, file: {
    name: file.name, mimeType: file.type || 'application/octet-stream',
    size: file.size, base64: dataUrl.slice(dataUrl.indexOf(',') + 1),
  } };
}

function escapeHtmlAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function createImagePrototypeHtml(dataUrl: string, alt: string): string {
  const safeUrl = escapeHtmlAttribute(dataUrl);
  const safeAlt = escapeHtmlAttribute(alt.trim() || t("设计原型图片"));
  return `<!doctype html><html lang="${getLocale()}"><head><meta charset="UTF-8">${IMAGE_PROTOTYPE_MARKER}<meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeAlt}</title><style>*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:#eef2f7}body{display:grid;place-items:center;padding:24px}img{display:block;max-width:100%;height:auto;border-radius:12px;background:white;box-shadow:0 18px 48px rgba(15,23,42,.16)}</style></head><body><img src="${safeUrl}" alt="${safeAlt}"></body></html>`;
}

export function imagePrototypeFromHtml(html: string): { dataUrl: string; alt: string } | null {
  if (!html.includes(IMAGE_PROTOTYPE_MARKER)) return null;
  const match = html.match(/<img\s+[^>]*src="(data:image\/(?:png|jpeg|webp|gif);base64,[^"]+)"[^>]*alt="([^"]*)"[^>]*>/i);
  if (!match) return null;
  const decode = (value: string) => value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  return { dataUrl: decode(match[1]), alt: decode(match[2]) };
}

export const DEFAULT_DESIGN_NOTES = `# 配套设计说明

## 业务逻辑

- 描述页面服务的用户场景、核心操作和业务规则。

## 页面与交互状态

- 列出默认、加载、空、错误、禁用和成功状态。
- 说明关键点击、跳转、弹窗、反馈和响应式变化。

## 数据逻辑

- 说明页面读取、提交和刷新哪些数据，以及必要的字段与状态映射。

## 代码实现提示

- 记录建议复用的组件、路由、接口和实现边界。

## 注意事项

- 补充权限、兼容性、可访问性、性能和暂未覆盖的例外情况。
`;

export const DEFAULT_VISUAL_PROTOTYPE_HTML = visualPrototypeHtml('zh-CN');

export function prototypePreviewDocument(html: string): string {
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; script-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">`;
  if (/<head(?:\s[^>]*)?>/i.test(html)) return html.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${policy}`);
  return `<!doctype html><html><head><meta charset="UTF-8">${policy}</head><body>${html}</body></html>`;
}

type DesignEditor = { projectCode: string } & (
  | { mode: 'create'; initial?: undefined }
  | { mode: 'edit'; initial: DesignPrototypeDetail }
  | { mode: 'notes'; initial: DesignPrototypeDetail; notes: string; start: string }
);

export function DesignWorkbench({ projectCode, prototypeCode }: { projectCode: string; prototypeCode?: string | null }) {
  useLocale();
  const queryClient = useQueryClient();
  const { project, canWrite, keepWriteDraft } = useProjectAccess(projectCode);
  const paused = useProjectReadPaused();
  const { projectName } = useProjectDisplayNames();
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const [selectedCode, setSelectedCode] = useState(prototypeCode);
  const [search, setSearch] = useState('');
  const [previewSize, setPreviewSize] = useState<PreviewSize>('fit');
  const [customWidth, setCustomWidth] = useState(1280);
  const [customHeight, setCustomHeight] = useState(800);
  const [viewMode, setViewMode] = useState<'preview' | 'notes'>('preview');
  const [editor, setEditor] = useState<DesignEditor | null>(null);
  const prototypesQuery = useQuery({
    queryKey: ['design-prototypes', projectCode],
    queryFn: () => listDesignPrototypes(projectCode),
  });
  const requirementsQuery = useQuery({
    queryKey: ['requirements', projectCode],
    queryFn: () => listRequirements(projectCode),
  });
  const prototypes = useMemo(() => prototypesQuery.data?.filter(item => item.project_code === projectCode) ?? [], [prototypesQuery.data, projectCode]);
  const requestedCode = editor?.initial?.code ?? selectedCode;
  const selected = requestedCode === undefined ? prototypes[0] : prototypes.find(item => item.code === requestedCode);
  const detailQuery = useQuery({
    queryKey: ['design-prototype', selected?.code],
    queryFn: selected ? () => getDesignPrototype(selected.code) : skipToken,
  });
  useEffect(() => {
    if (selectedCode === undefined && prototypes[0]) setSelectedCode(prototypes[0].code);
  }, [prototypes, selectedCode]);

  const visiblePrototypes = useMemo(() => {
    const keyword = search.trim().toLocaleLowerCase();
    if (!keyword) return prototypes;
    return prototypes.filter((prototype) => [prototype.title, prototype.summary, ...prototype.linked_requirements.map((item) => item.title)].join(' ').toLocaleLowerCase().includes(keyword));
  }, [prototypes, search]);
  function refresh(target: DesignEditor) {
    if (target.initial) void queryClient.invalidateQueries({ queryKey: ['design-prototype', target.initial.code] });
    void queryClient.invalidateQueries({ queryKey: ['design-prototypes', target.projectCode] });
  }
  const mutation = useMutation({
    mutationFn: async ({ target, input }: { target: DesignEditor; input: DesignPrototypeInput }) => {
      const saved = target.initial
        ? await reviseDesignPrototype(target.initial.code, input)
        : await createDesignPrototype(target.projectCode, input);
      if (saved.project_code !== target.projectCode || !saved.code || (target.initial && target.initial.code !== saved.code)) {
        throw new Error(t('设计资料读取不完整，请刷新后重试。'));
      }
      return saved;
    },
    onSuccess: (prototype, { target }) => {
      queryClient.setQueryData(['design-prototype', prototype.code], prototype);
      // Navigation can finish before the directory refetch. Keep large bodies only in the detail cache.
      if (target.mode === 'create') {
        queryClient.setQueryData<DesignPrototypeSummary[]>(['design-prototypes', target.projectCode], list =>
          !list || list.some(item => item.code === prototype.code) ? list : [normalizeDesignPrototype(prototype), ...list]);
      }
      void queryClient.invalidateQueries({ queryKey: ['design-prototypes', target.projectCode] });
      if (target.mode === 'create' && target.projectCode === projectCode) {
        setSelectedCode(prototype.code);
        setSearch('');
        setViewMode('preview');
      }
      setEditor(current => current === target ? null : current);
    },
    onError: (error, { target }) => {
      const denied = error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
      if (denied || designConflict(error)) refresh(target);
      if (denied) {
        setEditor(current => current === target ? null : current);
        void queryClient.invalidateQueries({ queryKey: ['project', target.projectCode] });
      }
    },
  });

  // Wait until the successful dialog has unmounted and released its draft guard.
  const createdCode = mutation.isSuccess && mutation.variables.target.mode === 'create' ? mutation.data.code : undefined;
  useEffect(() => {
    if (createdCode && !editor && createdCode !== prototypeCode) {
      navigateWorkspace(designWorkspacePath(projectCode, createdCode), { replace: true });
    }
  }, [createdCode, editor, projectCode, prototypeCode]);

  const { failed, retry: retryReads } = projectReadErrors([prototypesQuery, requirementsQuery, detailQuery]);
  const currentProject = project.data?.code === projectCode;
  const detail = !failed && detailQuery.data?.project_code === projectCode && detailQuery.data.code === selected?.code
    ? detailQuery.data : undefined;
  // The directory and detail can refresh in either order. Never submit from an already outdated detail.
  const behind = Boolean(selected && detail && selected.current_revision > detail.current_revision);
  const reload = detailQuery.refetch;
  useEffect(() => {
    if (behind && !paused && !retryReads) void reload({ cancelRefetch: false });
  }, [behind, paused, retryReads, reload, selected?.code, selected?.current_revision]);
  const retry = retryReads ?? (behind ? () => { void reload(); } : undefined);
  const keepEditor = currentProject && keepWriteDraft && !failed && editor?.projectCode === projectCode
    && (!editor.initial || (detail?.can_edit && detail.code === editor.initial.code));
  if (editor && !keepEditor) setEditor(null);
  const writable = currentProject && canWrite && !paused && !failed && !retry;
  const canStart = writable && !mutation.isPending;
  const notes = keepEditor && editor?.mode === 'notes' ? editor : null;
  const dialog = keepEditor && editor?.mode !== 'notes' ? editor : null;
  const newer = notes && detail && detail.current_revision > notes.initial.current_revision ? detail : undefined;
  const original = notes?.initial;
  const comparison = useMemo(() => original && newer
    ? { base: prototypeFields(original), latest: prototypeFields(newer) } : null, [original, newer]);
  const notesGuard = useDraftGuard(Boolean(notes && notes.notes !== notes.start), t('有未保存的修改，确定放弃吗？'));
  const notesBlocked = mutation.isPending || paused || Boolean(retry || newer) || designConflict(mutation.error);

  function leaveNotes() {
    if (mutation.isPending || (notes && !notesGuard.confirmDiscard())) return false;
    mutation.reset();
    setEditor(null);
    return true;
  }
  function openEditor(mode: DesignEditor['mode']) {
    if (!canStart || !leaveNotes()) return;
    if (mode === 'create') setEditor({ mode, projectCode });
    else if (detail?.can_edit) {
      if (mode === 'edit') setEditor({ mode, projectCode, initial: detail });
      else {
        const start = detail.notes_markdown || t(DEFAULT_DESIGN_NOTES);
        setEditor({ mode, projectCode, initial: detail, notes: start, start });
      }
    }
  }
  function save(input: DesignPrototypeInput) {
    if (!editor || !keepEditor || !canStart || newer || designConflict(mutation.error)) return;
    if (editor.initial && (!input.base_revision || input.base_revision !== detail?.current_revision)) return;
    mutation.mutate({ target: editor, input });
  }

  if (project.error instanceof ApiError && !transientTaskError(project.error)) {
    return <WorkbenchError error={project.error} retry={project.refetch} />;
  }
  if (prototypesQuery.isLoading || requirementsQuery.isLoading) return <WorkbenchLoading label={t("正在加载设计原型…")} />;
  if (failed && failed !== detailQuery) return <WorkbenchError error={failed.error} retry={failed.refetch} />;
  const linkedRequirementCount = new Set(prototypes.flatMap((prototype) => prototype.linked_requirements.map((item) => item.requirement_code))).size;
  const preset = PREVIEW_SIZE_PRESETS.find((item) => item.value === previewSize);
  const frameWidth = previewSize === 'custom' ? customWidth : preset?.width;
  const frameHeight = previewSize === 'custom' ? customHeight : preset?.height ?? 620;

  return (
    <ProjectSyncBoundary retry={retry}>
    <main className="min-h-0 flex-1 overflow-y-auto bg-slate-100/70 p-4 lg:p-5">
      <section className="mx-auto flex min-h-[calc(100vh-86px)] max-w-[1720px] flex-col">
        <header className="mb-4 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="ui-page-title">{t("{0} · 设计", { "0": projectName || t('项目') })}</h1>
            <p className="ui-page-description">{t("集中管理 HTML、图片、URL 链接和特殊文件，关联需求并保留配套说明。")}</p>
          </div>
          <div className="flex items-center gap-2">
            <div className="hidden h-9 items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 text-xs text-slate-500 shadow-sm sm:flex"><span>{t(prototypes.length === 1 ? '1 份资料' : '{0} 份资料', { 0: prototypes.length })}</span><i className="h-3 w-px bg-slate-200" /><span>{t(linkedRequirementCount === 1 ? '1 个关联需求' : '{0} 个关联需求', { 0: linkedRequirementCount })}</span></div>
            {writable && <button type="button" disabled={mutation.isPending} onClick={() => openEditor('create')} className="ui-button ui-button-primary">{t("添加设计资料")}</button>}
          </div>
        </header>

        {!selected && requestedCode !== undefined ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            {t(requestedCode === null ? '设计资料链接无效。' : '当前项目中找不到这份设计资料。')}
            <a className="ui-next-action" href={designWorkspacePath(projectCode)}>{t('查看全部设计资料')}</a>
          </div>
        ) : prototypes.length === 0 ? (
          <EmptyDesignState canWrite={writable} onCreate={() => openEditor('create')} />
        ) : (
          <div className="grid min-h-0 content-start gap-3 xl:flex-1 xl:content-stretch xl:grid-cols-[270px_minmax(560px,1fr)_290px]">
            <DocumentDirectory label={t('设计方案')} openLabel={t('设计方案')} closeLabel={t('返回设计预览')}
              count={visiblePrototypes.length} filtered={Boolean(search)} selected={selected?.code}>
              <div className="shrink-0 border-b border-slate-100 p-3.5"><div className="flex items-center justify-between"><div><h2 className="text-sm font-bold text-slate-900">{t("设计方案")}</h2><p className="mt-0.5 text-[11px] text-slate-500">{t("HTML、图片、链接与文件")}</p></div><span className="rounded-full bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-500">{visiblePrototypes.length}</span></div><input aria-label={t("搜索设计方案")} value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("搜索方案、界面或需求")} className="form-control form-control-compact mt-3 w-full" /></div>
              <div className="scroll-region min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-2.5">
                {visiblePrototypes.map((prototype) => {
                  const meta = STATUS_META[prototype.status];
                  const active = selected?.code === prototype.code;
                  return (
                    <a key={prototype.code} aria-current={active || undefined}
                      href={designWorkspacePath(projectCode, prototype.code)}
                      onClick={event => {
                        if (mutation.isPending) event.preventDefault();
                        else if (active && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                          event.preventDefault();
                          if (leaveNotes()) {
                            setViewMode('preview');
                            previewHeading.current?.focus();
                          }
                        }
                      }}
                      className={`block break-words rounded-xl border p-3 transition ${active
                        ? 'border-cyan-300 bg-cyan-50/70 shadow-sm' : 'border-slate-100 bg-white hover:border-slate-200 hover:bg-slate-50'}`}>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ring-1 ${meta.className}`}>{t(meta.label)}</span>
                        <span className="text-[11px] text-slate-500">{t('第 {version} 版', { version: prototype.current_revision })}</span>
                      </div>
                      <h3 className="mt-2 text-sm font-bold leading-5 text-slate-800">{prototype.title}</h3>
                      <p className="mt-1 line-clamp-2 text-[11px] leading-5 text-slate-500">{prototype.summary || t('暂无设计范围')}</p>
                      <div className="mt-2 flex flex-wrap items-center justify-between text-[11px] text-slate-500">
                        <span>{t(prototype.linked_requirements.length === 1 ? '1 个需求' : '{0} 个需求', { 0: prototype.linked_requirements.length })}</span>
                        <time>{prototype.updated_at ? new Date(prototype.updated_at).toLocaleDateString(getLocale()) : '—'}</time>
                      </div>
                    </a>
                  );
                })}
                {visiblePrototypes.length === 0 && <div className="grid min-h-40 place-items-center text-xs text-slate-500">{t("没有匹配的设计资料")}</div>}
              </div>
            </DocumentDirectory>

            <section className="flex xl:min-h-[720px] min-w-0 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" aria-label={t("视觉与交互预览")}>
              <div className="flex min-h-14 flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
                <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1 basis-32">
                    <span className="text-[11px] font-semibold text-cyan-800">{viewMode === 'preview' ? t('交互预览') : t('配套说明')}</span>
                    <h2 tabIndex={-1} ref={previewHeading} className="mt-1 scroll-mt-4 break-words text-sm font-bold text-slate-900">{detail?.title ?? selected?.title}</h2>
                  </div>
                  {detail?.can_edit && writable &&
                    <button type="button" disabled={mutation.isPending} onClick={() => openEditor('edit')}
                      className="ui-button ui-button-secondary">{t('编辑并创建新版本')}</button>}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <div className="ui-segmented" role="group" aria-label={t("设计内容")}><ViewportButton active={viewMode === 'preview'} label={t("设计资料")} onClick={() => { if (leaveNotes()) setViewMode('preview'); }} /><ViewportButton active={viewMode === 'notes'} label={t("配套说明")} onClick={() => setViewMode('notes')} /></div>
                  {viewMode === 'preview' && detail && designContentKind(detail) !== 'file' && <PreviewSizeControl value={previewSize} customWidth={customWidth} customHeight={customHeight} onChange={setPreviewSize} onWidthChange={setCustomWidth} onHeightChange={setCustomHeight} />}
                </div>
              </div>
              <div className={`min-h-0 flex-1 overflow-auto p-2 sm:p-4 ${viewMode === 'preview' ? 'bg-[radial-gradient(#cbd5e1_0.7px,transparent_0.7px)] bg-[size:18px_18px]' : 'bg-slate-50'}`}>
                {detailQuery.isLoading ? <WorkbenchLoading label={t('正在加载设计资料…')} />
                  : failed ? <WorkbenchError error={failed.error} retry={failed.refetch} />
                  : !detail ? <WorkbenchError error={new Error(t('设计资料读取不完整，请刷新后重试。'))} retry={detailQuery.refetch} />
                  : viewMode === 'preview' ? <DesignContentPreview key={`${detail.code}-${detail.current_revision}`} detail={detail} width={frameWidth} height={frameHeight} />
                  : <DesignNotesPanel detail={detail} notes={notes?.notes} revision={notes?.initial.current_revision} pending={mutation.isPending} blocked={notesBlocked}
                      onEdit={canStart && detail.can_edit ? () => openEditor('notes') : undefined}
                      onCancel={leaveNotes} onChange={value => notes && setEditor({ ...notes, notes: value })}
                      onSave={() => notes && save(designNotesRevision(notes.initial, notes.notes))}>
                      {notes && newer && comparison && <DraftChanges key={newer.current_revision} revision={newer.current_revision}
                        labels={designLabels} format={formatDesignField} {...comparison}
                        draft={{ ...comparison.base, notes_markdown: notes.notes === notes.start ? notes.initial.notes_markdown : notes.notes }}
                        onMerge={merged => {
                          if (!canStart) return;
                          // A starter template is a local convenience, not an edit to the empty server value.
                          const keepTemplate = !notes.initial.notes_markdown && !newer.notes_markdown && notes.notes === notes.start;
                          setEditor(keepTemplate ? { ...notes, initial: newer }
                            : { ...notes, initial: newer, notes: merged.notes_markdown, start: newer.notes_markdown });
                          mutation.reset();
                        }} />}
                      {notes && mutation.error && !newer && <DesignSaveError error={mutation.error} onRetry={() => refresh(notes)} />}
                    </DesignNotesPanel>}

              </div>
            </section>

            {detail && <DesignDetails detail={detail} />}
          </div>
        )}
      </section>

      {dialog && <PrototypeEditorDialog key={`${dialog.projectCode}-${dialog.initial?.code ?? 'new'}`}
        mode={dialog.mode} initial={dialog.initial} latest={dialog.initial ? detail : undefined}
        requirements={requirementsQuery.data ?? []} pending={mutation.isPending} error={mutation.error}
        onClose={leaveNotes} onSubmit={save} onMerge={mutation.reset} onRetry={() => refresh(dialog)} />}
    </main>
    </ProjectSyncBoundary>
  );
}

function DesignDetails({ detail }: { detail: DesignPrototypeDetail }) {
  const { memberName } = useProjectDisplayNames();
  const status = STATUS_META[detail.status];
  return (
    <aside aria-label={t('原型详情')} className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm xl:min-h-[720px]">
      <div className="border-b border-slate-100 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={`rounded-full px-2.5 py-1 text-[11px] font-bold ring-1 ${status.className}`}>{t(status.label)}</span>
          <code className="break-all text-[11px] text-slate-500">{detail.code}</code>
        </div>
        <h2 className="mt-3 break-words text-lg font-bold leading-6 text-slate-900">{detail.title}</h2>
        <p className="mt-2 break-words text-xs leading-5 text-slate-500">{detail.summary || t('暂无设计范围')}</p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DetailSection title={t('关联的需求')} count={detail.linked_requirements.length}>
          {detail.linked_requirements.length ? <div className="space-y-2">
            {detail.linked_requirements.map(requirement => (
              <a key={requirement.requirement_code} href={requirementWorkspacePath(detail.project_code, {
                requirementCode: requirement.requirement_code, prototypeCode: detail.code,
              })} title={t('需求编码：{0}', { 0: requirement.requirement_code })}
                className="block rounded-xl border border-slate-100 bg-slate-50 p-3 hover:border-cyan-200 hover:bg-cyan-50/40">
                <div className="break-words text-xs font-bold leading-5 text-slate-700">{requirement.title} <span aria-hidden="true" className="text-cyan-800">↗</span></div>
                <div className="mt-1 truncate text-[11px] text-slate-500">{requirement.feature_name || t('尚未绑定功能')}</div>
              </a>
            ))}
          </div> : <EmptyDetail label={t('尚未关联结构化需求点')} />}
        </DetailSection>
        <DetailSection title={t('版本记录')} count={detail.revisions.length}>
          <ol className="space-y-3">
            {detail.revisions.map((revision, index) => {
              const url = revision.content_kind === 'url' && designExternalUrl(revision.external_url ?? '');
              return (
                <li key={revision.code} className="relative pl-5">
                  <span className={`absolute left-0 top-1.5 h-2 w-2 rounded-full ${index === 0 ? 'bg-cyan-500 ring-4 ring-cyan-50' : 'bg-slate-300'}`} />
                  {index < detail.revisions.length - 1 && <span className="absolute bottom-[-14px] left-[3px] top-4 w-px bg-slate-200" />}
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <strong className="text-xs text-slate-700">{t('第 {version} 版', { version: revision.revision })}</strong>
                    <time className="text-[11px] text-slate-500">{new Date(revision.created_at).toLocaleDateString(getLocale())}</time>
                  </div>
                  <p className="mt-1 break-words text-[11px] leading-4 text-slate-500">{formatRevisionSummary(revision)}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <span className="break-words text-[11px] text-slate-500">{memberName(revision.created_by)}</span>
                    {revision.has_notes && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-bold text-slate-500">{t('含配套说明')}</span>}
                  </div>
                  {revision.content_kind === 'file' && <div className="mt-2 space-y-1">
                    <p className="break-all text-[11px] text-slate-500">{revision.file_name} · {formatFileSize(revision.file_size)}</p>
                    <DesignFileDownload prototypeCode={detail.code} revision={revision.revision} fileName={revision.file_name || detail.title} />
                  </div>}
                  {url && <a href={url} target="_blank" rel="noopener noreferrer" className="mt-2 block break-words text-[11px] text-cyan-700 underline">{t('打开此版本链接')}</a>}
                </li>
              );
            })}
          </ol>
        </DetailSection>
      </div>
    </aside>
  );
}

export function DesignContentPreview({ detail, width, height }: { detail: DesignPrototypeDetail; width?: number | null; height: number }) {
  useLocale();
  const kind = designContentKind(detail);
  const [previewUrl, setPreviewUrl] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const url = designExternalUrl(detail.external_url ?? '');
  if (kind === 'file') return (
    <div className="mx-auto grid min-h-[480px] max-w-2xl place-items-center rounded-xl border border-slate-200 bg-white p-8 text-center shadow-sm">
      <div className="min-w-0"><span className="text-4xl text-cyan-700">▤</span><h3 className="mt-4 break-all text-lg font-bold text-slate-900">{detail.file_name || detail.title}</h3><p className="mt-2 text-sm text-slate-500">{formatFileSize(detail.file_size)}</p><p className="mt-2 break-all text-xs text-slate-500">{detail.file_mime_type || 'application/octet-stream'}</p><p className="mb-5 mt-5 text-sm text-slate-500">{t("文件已保存，可下载后使用对应软件打开。")}</p><DesignFileDownload prototypeCode={detail.code} revision={detail.current_revision} fileName={detail.file_name || detail.title} /></div>
    </div>
  );
  if (kind === 'url' && !url) return <div role="alert" className="rounded-xl bg-white p-6 text-sm text-rose-700">{t("链接无效，仅支持不含登录凭据的 HTTP 或 HTTPS 地址。")}</div>;
  return (
    <div className="mx-auto flex-none overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl shadow-slate-900/10 transition-[width,height]" style={{ width: width == null ? '100%' : `${width}px` }}>
      {kind === 'url' && <div className="border-b border-slate-200 p-5"><p className="break-all text-sm text-slate-600">{url}</p><div className="mt-4 flex flex-wrap gap-2"><a href={url ?? undefined} target="_blank" rel="noopener noreferrer" className="ui-button ui-button-primary">{t("在原站打开")}</a><button type="button" className="ui-button ui-button-secondary" onClick={() => { setPreviewError(false); setPreviewUrl(!previewUrl); }}>{previewUrl ? t("收起网页预览") : t("尝试网页预览")}</button></div><p className="mt-3 text-xs leading-5 text-slate-500">{t("网页内容由原站提供，可能需要登录，也可能不允许嵌入。若无法预览，请在原站打开。")}</p>{previewError && <p role="alert" className="mt-2 text-xs text-rose-700">{t("网页预览加载失败，请在原站打开。")}</p>}</div>}
      {kind === 'url' ? previewUrl && <iframe title={t("{0} 网页预览", { "0": detail.title })} src={url ?? undefined} sandbox="allow-scripts" referrerPolicy="no-referrer" onError={() => setPreviewError(true)} style={{ height: width == null ? `min(${height}px, 68dvh)` : height }} className="w-full border-0 bg-white" /> : <iframe title={t("{0} 视觉与交互原型", { "0": detail.title })} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={prototypePreviewDocument(detail.html_content)} style={{ height: width == null ? `min(${height}px, 68dvh)` : height }} className="w-full border-0 bg-white" />}
    </div>
  );
}

function DesignFileDownload({ prototypeCode, revision, fileName }: { prototypeCode: string; revision: number; fileName: string }) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  async function download() {
    setDownloading(true);
    setError('');
    try {
      const blob = await getDesignPrototypeFile(prototypeCode, revision);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = Array.from(fileName, (character) => character < ' ' || character === '\u007f' || character === '/' || character === '\\' ? '_' : character).join('');
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("文件下载失败"));
    } finally {
      setDownloading(false);
    }
  }
  return <div><button type="button" disabled={downloading} className="ui-button ui-button-secondary" onClick={() => void download()}>{downloading ? t("下载中…") : t("下载文件")}</button>{error && <p role="alert" className="mt-2 text-xs text-rose-700">{error}</p>}</div>;
}

function ViewportButton({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return <button type="button" aria-pressed={active} onClick={onClick} className="ui-segmented-item">{label}</button>;
}

function PreviewSizeControl({ value, customWidth, customHeight, onChange, onWidthChange, onHeightChange }: {
  value: PreviewSize;
  customWidth: number;
  customHeight: number;
  onChange: (value: PreviewSize) => void;
  onWidthChange: (value: number) => void;
  onHeightChange: (value: number) => void;
}) {
  const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
  return <div className="flex min-h-8 max-w-full flex-wrap items-center gap-1 rounded-lg border border-slate-200 bg-white px-1 shadow-sm" aria-label={t("预览尺寸")}>
    <select aria-label={t("预览宽高")} value={value} onChange={(event) => onChange(event.target.value as PreviewSize)} className="h-6 rounded-md bg-transparent px-1.5 text-[12px] font-medium text-slate-600 outline-none">
      {PREVIEW_SIZE_PRESETS.map((item) => <option key={item.value} value={item.value}>{t(item.label)}</option>)}
      <option value="custom">{t("自定义尺寸")}</option>
    </select>
    {value === 'custom' && <div className="flex items-center gap-1 border-l border-slate-200 pl-1 text-[11px] text-slate-500">
      <input aria-label={t("自定义预览宽度")} type="number" min={320} max={2560} value={customWidth} onChange={(event) => onWidthChange(clamp(event.target.valueAsNumber, 320, 2560))} className="h-6 w-14 rounded bg-slate-50 px-1 text-center text-xs font-medium leading-4 text-slate-600 outline-none focus:ring-1 focus:ring-cyan-400" />
      <span>×</span>
      <input aria-label={t("自定义预览高度")} type="number" min={480} max={1800} value={customHeight} onChange={(event) => onHeightChange(clamp(event.target.valueAsNumber, 480, 1800))} className="h-6 w-14 rounded bg-slate-50 px-1 text-center text-xs font-medium leading-4 text-slate-600 outline-none focus:ring-1 focus:ring-cyan-400" />
    </div>}
  </div>;
}

function DetailSection({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  return <section className="border-b border-slate-100 p-4"><div className="mb-3 flex items-center justify-between"><h3 className="text-xs font-bold text-slate-800">{title}</h3><span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-500">{count}</span></div>{children}</section>;
}

function EmptyDetail({ label }: { label: string }) {
  return <div className="rounded-xl border border-dashed border-slate-200 p-4 text-center text-[11px] text-slate-500">{label}</div>;
}

function DesignSaveError({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return <div role="alert" className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
    {t("保存失败：{0}", { "0": error.message })}
    {designConflict(error) && onRetry && <button type="button" className="ui-next-action" onClick={onRetry}>{t("重新同步")}</button>}
  </div>;
}

function DesignNotesPanel({ detail, notes, revision, pending, blocked, onEdit, onChange, onCancel, onSave, children }: {
  detail: DesignPrototypeDetail;
  notes?: string;
  revision?: number;
  pending: boolean;
  blocked: boolean;
  onEdit?: () => void;
  onChange: (notes: string) => void;
  onCancel: () => void;
  onSave: () => void;
  children?: React.ReactNode;
}) {
  return (
    <article className="mx-auto max-w-4xl rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:px-8 sm:py-7 xl:min-h-[620px]">
      <header className="mb-6 flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
        <div className="min-w-0 flex-1 basis-48">
          <h3 className="text-lg font-bold text-slate-900">{t("配套设计说明")}</h3>
          <p className="mt-1 text-xs text-slate-500">{revision ? t("基于第 {value0} 版创建新版本，保留已有历史。", { value0: String(revision) }) : t('说明与设计资料保存在同一版本中。')}</p>
        </div>
        {onEdit && detail.notes_markdown && notes === undefined && <button type="button" onClick={onEdit} className="ui-button ui-button-secondary">{t("编辑说明")}</button>}
      </header>
      {notes !== undefined && detail.can_edit ? (
        <fieldset disabled={pending} className="min-w-0 space-y-4">
          {children}
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-inner">
            <div className="flex h-9 items-center justify-between border-b border-slate-200 bg-slate-50 px-3 text-[11px] text-slate-500"><span className="font-medium">Markdown</span><span>{t("{0} 字符", { "0": notes.length.toLocaleString(getLocale()) })}</span></div>
            <textarea aria-label={t("配套设计说明")} value={notes} onChange={(event) => onChange(event.target.value)} spellCheck={false} className="min-h-[470px] w-full resize-y bg-white p-4 font-sans text-sm leading-6 text-slate-700 outline-none placeholder:text-slate-500 focus:bg-cyan-50/20" />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={onCancel} className="ui-button ui-button-secondary">{t("取消")}</button>
            <button type="button" disabled={blocked} onClick={onSave} className="ui-button ui-button-primary">{pending ? t("保存中…") : t("保存为新版本")}</button>
          </div>
        </fieldset>
      ) : detail.notes_markdown ? (
        <MarkdownDocument content={detail.notes_markdown} />
      ) : (
        <div className="grid py-8 xl:min-h-[470px] place-items-center text-center"><div><strong className="text-sm text-slate-700">{t("当前版本尚无配套说明")}</strong><p className="mt-2 text-xs text-slate-500">{t("可以补充业务、数据、代码逻辑和注意事项。")}</p>{onEdit && <button type="button" onClick={onEdit} className="ui-button ui-button-primary mt-4">{t("编写说明")}</button>}</div></div>
      )}
    </article>
  );
}

function EmptyDesignState({ canWrite, onCreate }: { canWrite: boolean; onCreate: () => void }) {
  return (
    <div className="grid flex-1 place-items-center rounded-3xl border border-dashed border-cyan-200 bg-white p-6 text-center shadow-sm sm:p-10">
      <div className="max-w-xl">
        <h2 className="text-xl font-bold text-slate-950">{t(canWrite ? '添加第一份设计资料' : '暂无设计资料')}</h2>
        <p className="mt-3 text-sm leading-7 text-slate-500">
          {t(canWrite ? '支持 HTML 文件展示、图片展示、URL 链接和特殊文件存储，可关联需求并保留版本与配套说明。' : '成员添加设计资料后，你可以在这里查看预览、配套说明和关联需求。')}
        </p>
        {canWrite && <button type="button" onClick={onCreate} className="ui-button ui-button-primary mt-6">{t('添加设计资料')}</button>}
      </div>
    </div>
  );
}

export function PrototypeEditorDialog({ mode, initial, latest = initial, requirements, pending, error, onClose, onSubmit, onMerge, onRetry }: {
  mode: 'create' | 'edit';
  initial?: DesignPrototypeDetail;
  latest?: DesignPrototypeDetail;
  requirements: Requirement[];
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (input: DesignPrototypeInput) => void;
  onMerge?: () => void;
  onRetry?: () => void;
}) {
  useLocale();
  const paused = useProjectReadPaused();
  const [base, setBase] = useState(() => ({ detail: initial, fields: prototypeFields(initial) }));
  const [draft, setDraft] = useState(base.fields);
  const [alternates, setAlternates] = useState<Partial<Record<DesignPrototypeKind, PrototypeContent>>>({});
  const [changeSummary, setChangeSummary] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileError, setFileError] = useState('');
  const [readingFile, setReadingFile] = useState(false);
  const fileReadVersion = useRef(0);
  const { title, summary, status, content, requirement_codes: requirementCodes } = draft;
  const mediaKind = content.kind;
  const html = 'html' in content ? content.html : '';
  const image = useMemo(() => mediaKind === 'image' ? imagePrototypeFromHtml(html) : null, [mediaKind, html]);
  const imageDataUrl = image?.dataUrl;
  const imageAlt = content.kind === 'image' ? content.alt : '';
  const externalUrl = content.kind === 'url' ? content.url : '';
  const validUrl = designExternalUrl(externalUrl);
  const file = content.kind === 'file' ? content.file : null;
  const existingFile = Boolean(file && file.base64 === undefined && sameDraftValue(content, base.fields.content));
  const hasContent = mediaKind === 'url' ? Boolean(validUrl)
    : mediaKind === 'file' ? file?.base64 !== undefined || existingFile : Boolean(html.trim());
  const valid = mode === 'create' ? !initial && !base.detail
    : Boolean(initial && base.detail && latest && initial.can_edit !== false && latest.can_edit !== false
      && latest.code === base.detail.code && initial.code === base.detail.code
      && latest.project_code === base.detail.project_code && initial.project_code === base.detail.project_code);
  const newer = valid && latest && base.detail && latest.current_revision > base.detail.current_revision ? latest : undefined;
  const latestFields = useMemo(() => newer && prototypeFields(newer), [newer]);
  const busy = pending || readingFile;
  const blocked = busy || paused || Boolean(newer || fileError) || designConflict(error) || !title.trim() || !hasContent
    || (mode === 'edit' && !changeSummary.trim());
  const otherChanges = Object.keys(alternates).length > 0;
  const dirty = otherChanges || readingFile || Boolean(changeSummary) || !sameDraftValue(draft, base.fields);
  const guard = useDraftGuard(valid && dirty, t('有未保存的修改，确定放弃吗？'));

  if (!valid) return null;

  function close() {
    if (!busy && guard.confirmDiscard()) onClose();
  }
  function patch(fields: Partial<PrototypeFields>) {
    setDraft(current => ({ ...current, ...fields }));
  }

  function selectKind(kind: DesignPrototypeKind) {
    if (kind === mediaKind || busy || paused) return;
    const cached = { ...alternates };
    const starter = (key: DesignPrototypeKind) => key === base.fields.content.kind ? base.fields.content : prototypeContent(key);
    if (!sameDraftValue(content, starter(mediaKind))) cached[mediaKind] = content;
    patch({ content: cached[kind] ?? starter(kind) });
    delete cached[kind];
    setAlternates(cached);
    setFileName('');
    setFileError('');
  }

  function merge(merged: PrototypeFields) {
    if (!newer || !latestFields || busy || paused) return;
    const cached = { ...alternates };
    const hidden = cached[merged.content.kind];
    if (hidden && !sameDraftValue(hidden, merged.content) && !window.confirm(t('有未保存的修改，确定放弃吗？'))) return;
    delete cached[merged.content.kind];
    setAlternates(cached);
    if (!sameDraftValue(content, merged.content)) setFileName('');
    setFileError('');
    setBase({ detail: newer, fields: latestFields });
    setDraft(merged);
    onMerge?.();
  }

  async function loadFile(file?: File) {
    if (!file || mediaKind === 'url' || busy || paused) return;
    setFileError('');
    const readVersion = ++fileReadVersion.current;
    setReadingFile(true);
    try {
      const content = await readPrototypeFile(mediaKind, file);
      if (readVersion !== fileReadVersion.current) return;
      patch({ content });
      setFileName(file.name);
      if (!title.trim() || title === t("产品界面与交互方案")) patch({ title: file.name.replace(/\.(?:html?|png|jpe?g|webp|gif)$/i, '') });
    } catch (cause) {
      if (readVersion === fileReadVersion.current) setFileError(cause instanceof Error ? cause.message : t("文件读取失败，请重新选择"));
    } finally {
      if (readVersion === fileReadVersion.current) setReadingFile(false);
    }
  }
  function toggleRequirement(code: string) {
    patch({ requirement_codes: requirementCodes.includes(code) ? requirementCodes.filter(item => item !== code) : [...requirementCodes, code] });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (blocked) return;
    if (otherChanges && !window.confirm(t('保存当前格式后，其他格式中暂存的修改将丢失。确定继续吗？'))) return;
    onSubmit(designInput(draft, base.detail?.current_revision, changeSummary));
  }

  return (
    <DialogLayer className="grid place-items-center bg-slate-950/60 p-3 sm:p-4" onDismiss={close} dismissDisabled={busy}>
      <section role="dialog" aria-modal="true" aria-labelledby="prototype-dialog-title" aria-busy={busy} className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-6xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl sm:max-h-[92dvh]">
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-slate-200 px-4 py-4 sm:px-6">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-cyan-700">{t('设计资料')} · {t('第 {version} 版', { version: (base.detail?.current_revision ?? 0) + 1 })}</p>
            <h2 id="prototype-dialog-title" className="mt-1 text-xl font-semibold leading-7 text-slate-950">{mode === 'create' ? t("添加设计资料") : t("编辑并创建新版本")}</h2>
            <p className="ui-help mt-1">{t("支持 HTML、图片、URL 链接和特殊文件；资料内容和配套说明按版本保存，可关联需求。")}</p>
          </div>
          <button type="button" disabled={busy} onClick={close} className="ui-button ui-button-secondary shrink-0 whitespace-nowrap">{t("关闭")}</button>
        </header>

        <ProjectFormControls>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <div className="modal-scroll-region min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
            <fieldset disabled={busy} className="min-w-0">
            {newer && latestFields && <div className="mb-4">
              <DraftChanges key={newer.current_revision} revision={newer.current_revision} labels={designLabels}
                base={base.fields} draft={draft} latest={latestFields} format={formatDesignField} onMerge={merge} />
              {newer.content_kind === 'file' && newer.file_name && <div className="mt-2">
                <DesignFileDownload prototypeCode={newer.code} revision={newer.current_revision} fileName={newer.file_name} />
              </div>}
            </div>}
            {error && !newer && <div className="mb-4"><DesignSaveError error={error} onRetry={onRetry} /></div>}
            <div className="grid gap-6 lg:grid-cols-[340px_minmax(0,1fr)]">
              <div className="space-y-4">
                <Field label={t("设计方案名称")}><input required autoFocus value={title} onChange={(event) => patch({ title: event.target.value })} className="form-control" /></Field>
                <Field label={t("设计范围")}><textarea rows={4} value={summary} onChange={(event) => patch({ summary: event.target.value })} placeholder={t("例如：项目工作台桌面端，覆盖导航、任务看板和任务详情")} className="form-control resize-y leading-6" /></Field>
                <Field label={t("状态")}><select value={status} onChange={(event) => patch({ status: event.target.value as DesignPrototypeStatus })} className="form-control bg-white"><option value="draft">{t("草稿")}</option><option value="ready">{t("可供开发")}</option>{mode === 'edit' && <option value="archived">{t("归档")}</option>}</select></Field>
                {mode === 'edit' && <Field label={t("本次变更说明")}><input required value={changeSummary} onChange={(event) => setChangeSummary(event.target.value)} placeholder={t("例如：更新文件、链接或设计内容")} className="form-control" /></Field>}
                <section>
                  <div className="flex items-center justify-between"><h3 className="ui-field-label">{t("关联需求（可多选）")}</h3><span className="ui-meta">{t("已选 {0}", { "0": requirementCodes.length })}</span></div>
                  <p className="ui-help mt-1">{t("用于开发任务查找本设计，不会展示在原型画面内。")}</p>
                  <div className="scroll-region mt-2 max-h-48 space-y-1 overflow-y-auto rounded-xl border border-slate-200 p-2 lg:max-h-64">
                    {requirements.map((requirement) => (
                      <label key={requirement.code} className={`flex cursor-pointer items-start gap-2 rounded-lg p-2.5 transition ${requirementCodes.includes(requirement.code) ? 'bg-cyan-50' : 'hover:bg-slate-50'}`}>
                        <input type="checkbox" checked={requirementCodes.includes(requirement.code)} onChange={() => toggleRequirement(requirement.code)} className="mt-0.5 accent-cyan-700" />
                        <span className="min-w-0"><strong className="block text-xs font-semibold leading-5 text-slate-700">{requirement.title}</strong><span className="ui-meta block truncate">{requirement.code}</span></span>
                      </label>
                    ))}
                    {requirements.length === 0 && <div className="p-4 text-center text-xs text-slate-500">{t("项目尚无结构化需求点")}</div>}
                  </div>
                </section>
              </div>

              <div className="flex min-w-0 flex-col">
                <div className="ui-segmented mb-4 w-fit" role="group" aria-label={t("设计资料类型")}>
                  <ViewportButton active={mediaKind === 'html'} label={t("交互 HTML")} onClick={() => selectKind('html')} />
                  <ViewportButton active={mediaKind === 'image'} label={t("界面图片")} onClick={() => selectKind('image')} />
                  <ViewportButton active={mediaKind === 'url'} label={t("URL 链接")} onClick={() => selectKind('url')} />
                  <ViewportButton active={mediaKind === 'file'} label={t("特殊文件")} onClick={() => selectKind('file')} />
                </div>
                {mediaKind !== 'url' && <label className="flex cursor-pointer flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-cyan-300 bg-cyan-50/60 px-4 py-3 text-xs leading-5 text-cyan-800 hover:bg-cyan-50 focus-within:ring-2 focus-within:ring-cyan-500">
                  <span className="min-w-0 flex-1 basis-48"><strong className="block font-semibold">{mediaKind === 'html' ? t("上传可运行的视觉原型") : mediaKind === 'image' ? t("上传界面原型图片") : t("上传特殊文件")}</strong><span className="mt-1 block text-xs leading-5 text-cyan-800">{mediaKind === 'html' ? t("HTML 可包含样式和交互脚本，最大 6 MiB") : mediaKind === 'image' ? t("支持 PNG、JPEG、WebP、GIF，最大 4 MiB") : t("支持任意格式，最大 20 MiB；保存后可下载")}</span></span>
                  <span className="ui-button ui-button-secondary max-w-48 shrink-0"><span className="truncate">{readingFile ? t("读取中…") : fileName || t("选择文件")}</span></span>
                  <input key={mediaKind} type="file" accept={mediaKind === 'html' ? '.html,.htm,text/html' : mediaKind === 'image' ? 'image/png,image/jpeg,image/webp,image/gif' : undefined} className="sr-only" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; void loadFile(file); }} />
                </label>}
                {fileError && <div role="alert" className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-xs leading-5 text-rose-700">{fileError}</div>}
                {mediaKind === 'html' ? (
                  <label className="ui-field-label mt-4 flex min-h-0 flex-1 flex-col">{t("视觉原型源码")}<textarea required value={html} onChange={(event) => { patch({ content: { kind: 'html', html: event.target.value } }); setFileError(''); }} spellCheck={false} className="mt-2 min-h-80 flex-1 resize-y rounded-xl border border-slate-800 bg-slate-950 p-4 font-mono text-xs font-normal leading-5 text-cyan-100 outline-none focus:ring-2 focus:ring-cyan-300 lg:min-h-[540px]" /></label>
                ) : mediaKind === 'image' ? (
                  <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3">
                    <Field label={t("图片说明")}><input required value={imageAlt} onChange={(event) => patch({ content: { kind: 'image', html, alt: event.target.value } })} placeholder={t("描述这张界面图，便于检索和无障碍阅读")} className="form-control" /></Field>
                    <div className="grid min-h-64 flex-1 place-items-center overflow-auto rounded-xl border border-slate-200 bg-[radial-gradient(#cbd5e1_0.7px,transparent_0.7px)] bg-[size:18px_18px] p-5 lg:min-h-[500px]">
                      {imageDataUrl ? <img src={imageDataUrl} alt={imageAlt || t("原型预览")} className="max-h-[620px] max-w-full rounded-lg bg-white object-contain shadow-xl shadow-slate-900/10" /> : <div className="max-w-sm text-center"><div className="mx-auto grid h-12 w-12 place-items-center rounded-xl bg-cyan-50 text-xl text-cyan-700">▧</div><strong className="mt-4 block text-sm text-slate-700">{t("选择一张界面图片")}</strong><p className="mt-2 text-xs leading-5 text-slate-500">{t("图片会作为独立 Revision 保存，并可在画布中按不同宽高预览。")}</p></div>}
                    </div>
                  </div>
                ) : mediaKind === 'url' ? (
                  <div className="rounded-xl border border-slate-200 bg-slate-50 p-5"><Field label={t("网页 URL")}><input type="url" required value={externalUrl} onChange={(event) => patch({ content: { kind: 'url', url: event.target.value } })} placeholder="https://example.com/design" className="form-control" /></Field><p className="mt-3 text-xs leading-6 text-slate-500">{t("保存完整 HTTP 或 HTTPS 链接。可在原站打开，或在详情中尝试网页预览；内容和访问权限由原站管理。")}</p>{externalUrl.trim() && !validUrl && <p role="alert" className="mt-2 text-xs text-rose-700">{t("请输入不含登录凭据的 HTTP 或 HTTPS 链接。")}</p>}</div>
                ) : (
                  <div className="mt-3 grid min-h-64 lg:min-h-[440px] place-items-center rounded-xl border border-slate-200 bg-slate-50 p-6 text-center"><div><div className="text-4xl text-cyan-700">▤</div><strong className="mt-4 block break-all text-sm text-slate-800">{file?.name || t("选择需要保存的文件")}</strong><p className="mt-2 text-xs text-slate-500">{file ? formatFileSize(file.size) : t("如设计源文件、文档或压缩包，最大 20 MiB")}</p><p className="mt-3 text-xs leading-6 text-slate-500">{t("保存后可以下载，使用对应的软件打开。")}{existingFile ? t("未选择新文件时，保留当前文件。") : ''}</p></div></div>
                )}
              </div>
            </div>
            </fieldset>
          </div>

          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-4 py-4 sm:px-6">
            <span className="ui-help min-w-0 flex-1 basis-64">{base.detail ? t("基于第 {value0} 版创建新版本，保留已有历史。", { value0: String(base.detail.current_revision) }) : t("资料内容和配套说明按版本保存，可关联需求。")}</span>
            <div className="ml-auto flex shrink-0 gap-2"><button type="button" disabled={busy} onClick={close} className="ui-button ui-button-secondary">{t("取消")}</button><button type="submit" disabled={blocked} className="ui-button ui-button-primary">{pending ? t("保存中…") : mode === 'create' ? t("保存设计资料") : t("保存为新版本")}</button></div>
          </footer>
        </form>
        </ProjectFormControls>
      </section>
    </DialogLayer>
  );
}
