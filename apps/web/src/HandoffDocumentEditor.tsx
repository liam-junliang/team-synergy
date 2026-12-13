import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { MarkdownEditorField } from './MarkdownEditorField';
import {
  bindProjectHomeDocument, createHandoffDocument, getHandoffDocument, reviseHandoffDocument,
  type HandoffDocumentDetail, type HandoffDocumentInput, type HandoffDocumentKind, type HandoffDocumentSummary,
  type HandoffFolder, type ProjectHome, type ProjectHomeSlot,
} from './api';
import { ApiError, connectionFailed, userFacingError } from './apiError';
import { DraftChanges } from './DraftChanges';
import { sameDraftValue } from './draftFields';
import { t, systemFolderName } from './i18n';
import { projectReadErrors, ProjectSyncBoundary } from './taskRefresh';
import { useLocale } from './useLocale';
import { projectDocumentWorkspacePath } from './workspaceRouting';
import { WorkspaceDialog, WorkspaceFormDialog } from './WorkspaceDialog';

export const kindMeta: Record<HandoffDocumentKind, { label: string; short: string; badge: string }> = {
  doc: { label: 'doc · 普通文档', short: 'doc', badge: 'bg-slate-100 text-slate-600' },
  api: { label: 'api · 接口文档', short: 'api', badge: 'bg-violet-100 text-violet-700' },
  diagram: { label: 'diagram · 图表', short: 'diagram', badge: 'bg-cyan-100 text-cyan-700' },
};

const apiDocumentTemplate = '# 接口名称\n\n## 使用场景\n\n## 鉴权与权限\n\n## 请求\n\n## 响应\n\n## 错误码\n\n## 幂等与重试\n\n## 联调示例\n\n## 变更注意事项';

export function canonicalDocumentKind(kind: HandoffDocumentSummary['kind']): HandoffDocumentKind {
  return kind === 'api' || kind === 'diagram' ? kind : 'doc';
}

export function handoffRevisionInput(document: HandoffDocumentDetail, draft: HandoffDocumentInput): HandoffDocumentInput {
  return { ...draft, base_revision: document.current_revision, kind: draft.kind === canonicalDocumentKind(document.kind) ? undefined : draft.kind };
}

export function homeDocumentRevision(document: HandoffDocumentDetail, draft: Pick<HandoffDocumentInput, 'title' | 'summary' | 'content' | 'change_summary'>): HandoffDocumentInput {
  return { ...draft, base_revision: document.current_revision, title: draft.title.trim(), summary: draft.summary?.trim(), folder_code: document.folder_code, status: document.status };
}

export function projectDocumentDraft(document?: HandoffDocumentDetail, folderCode?: string | null, title = '') {
  return {
    title: document?.title ?? title,
    summary: document?.summary ?? '',
    content: document?.content ?? '',
    kind: canonicalDocumentKind(document?.kind ?? 'doc'),
    folder_code: document ? document.folder_code : folderCode ?? null,
  };
}

type EditorProps = {
  projectCode: string;
  documentCode?: string;
  folderCode?: string | null;
  folders?: HandoffFolder[];
  home?: { slot: ProjectHomeSlot; title: string; placeholder: string };
  onClose: () => void;
  onSaved: (document: HandoffDocumentSummary, home?: ProjectHome) => void;
};

export function HandoffDocumentEditor(props: EditorProps) {
  useLocale();
  const id = useId();
  const { documentCode, projectCode, home, onClose } = props;
  const query = useQuery({
    queryKey: ['handoff-document', documentCode],
    queryFn: documentCode ? () => getHandoffDocument(documentCode, 'metadata') : skipToken,
    refetchOnWindowFocus: documentCode ? 'always' : false,
  });
  const latest = query.data;
  const { failed, retry } = projectReadErrors(documentCode ? [query] : []);
  const title = home ? home.title + ' · ' + t(documentCode ? '编辑正文' : '新建文档')
    : t(documentCode ? '编辑项目文档' : '新建项目文档');
  const description = home ? t('首页直接引用文档库中的文档，正文更新会同步展示。')
    : t(documentCode ? '更新将保存为原文档的新版本。' : '支持 Markdown 和 TXT 文件。保存后团队成员即可阅读和分享。');

  if (documentCode && (failed || !latest || latest.project_code !== projectCode || latest.document_code !== documentCode ||
    !latest.can_edit || latest.status !== 'active' || (latest.source_kind && latest.source_kind !== 'project'))) {
    return <WorkspaceDialog id={id} title={title} description={description} onClose={onClose}>
      {query.isPending ? <p role="status">{t('正在读取文档正文…')}</p> : <div role="alert" className="space-y-3">
        <p className="text-sm text-rose-700">{query.error ? userFacingError(query.error) : t('此文档不可编辑，请关闭后重新选择文档。')}</p>
        <button type="button" className="ui-button ui-button-secondary" onClick={() => void query.refetch()}>{t('重试加载')}</button>
      </div>}
    </WorkspaceDialog>;
  }
  return <ProjectSyncBoundary retry={retry}>
    <DocumentForm key={JSON.stringify([projectCode, documentCode, home?.slot])} {...props} title={title} description={description}
      latest={documentCode ? latest : undefined} refresh={() => void query.refetch()} />
  </ProjectSyncBoundary>;
}

function DocumentForm({ projectCode, folderCode, folders, home, title, description, latest, refresh, onSaved, onClose }: EditorProps & {
  title: string; description: string; latest?: HandoffDocumentDetail; refresh: () => void;
}) {
  const client = useQueryClient();
  const [base, setBase] = useState(latest);
  const [draft, setDraft] = useState(() => projectDocumentDraft(base, folderCode, home?.title));
  const [changeSummary, setChangeSummary] = useState('');
  const [created, setCreated] = useState<HandoffDocumentSummary>();
  const [reading, setReading] = useState(false);
  const original = projectDocumentDraft(base, folderCode, home?.title);
  const newer = latest && base && latest.current_revision > base.current_revision ? latest : undefined;
  const stale = latest?.current_revision !== base?.current_revision;
  const missingFolder = !home && draft.folder_code && !folders?.some(f => f.folder_code === draft.folder_code);
  const dirty = !created && (Boolean(changeSummary) || !sameDraftValue(original, draft));
  const update = (patch: Partial<typeof draft>) => setDraft(current => ({ ...current, ...patch }));

  const save = useMutation({
    mutationFn: async ({ current, input, saved }: {
      current: HandoffDocumentDetail | undefined;
      input: HandoffDocumentInput;
      saved: HandoffDocumentSummary | undefined;
    }) => {
      if (current) return { document: await reviseHandoffDocument(current.document_code, input) };
      const document = saved ?? await createHandoffDocument(projectCode, input);
      if (!home) return { document };
      // Creating and binding are separate writes. A failed binding must reuse the saved document.
      if (!saved) {
        setCreated(document);
        void client.invalidateQueries({ queryKey: ['handoff-library', projectCode] });
      }
      const linked = await bindProjectHomeDocument(projectCode, home.slot, document.document_code);
      return { document, linked };
    },
    onError: error => {
      if (base && error instanceof ApiError && (error.code === 'project_document_revision_conflict' ||
          error.status === 403 || error.status === 404)) refresh();
    },
    onSuccess: result => onSaved(result.document, result.linked),
  });
  const conflict = save.error instanceof ApiError && save.error.code === 'project_document_revision_conflict';
  const disabled = stale || conflict || Boolean(missingFolder) || !draft.title.trim() || !draft.content.trim() ||
    Boolean(base && !changeSummary.trim());

  function submit() {
    const input = !base ? { ...draft, title: draft.title.trim(), summary: draft.summary.trim() }
      : home ? homeDocumentRevision(base, {
          title: draft.title, summary: draft.summary, content: draft.content, change_summary: changeSummary,
        }) : handoffRevisionInput(base, { ...draft, change_summary: changeSummary });
    save.mutate({ current: base, input, saved: created });
  }

  return <WorkspaceFormDialog id={home && 'home-dialog'} title={title} size={home ? 'wide' : 'large'}
    description={description} dirty={dirty} pending={save.isPending} onClose={onClose}
    onSubmit={submit} submitDisabled={reading || disabled}
    submitLabel={base ? t('保存新版本') : created ? t('重试绑定') : home ? t('创建并绑定') : t('创建文档')}>
    <div className="space-y-4">
      <fieldset className="min-w-0 space-y-4" disabled={reading || Boolean(created)}>
        {newer && base && <DraftChanges key={newer.current_revision} revision={newer.current_revision}
          labels={{ title: '文档标题', summary: '摘要', content: 'Markdown 正文', folder_code: '所属文件夹', kind: '文档类型' }}
          base={original} draft={draft} latest={projectDocumentDraft(newer)}
          format={(key, value) => {
            if (key === 'kind') return t(kindMeta[canonicalDocumentKind(value as HandoffDocumentKind)].label);
            if (key !== 'folder_code') return value ?? '';
            const folder = folders?.find(f => f.folder_code === value);
            return folder ? systemFolderName(folder) : value ? newer.folder_name ?? value : t('文档库根目录');
          }}
          onMerge={merged => { setBase(newer); setDraft(merged); save.reset(); }} />}
        {!newer && (stale || conflict) && <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
          {t('其他成员已保存新版本，当前草稿已保留。请重新同步后核对修改。')}
          <button type="button" onClick={refresh} className="ui-next-action ml-2">{t('重新同步')}</button>
        </div>}
        {!home && <div className="grid gap-4 sm:grid-cols-2">
          <label className="ui-field-label block">{t('文档类型')}
            <select value={draft.kind} onChange={event => update({ kind: event.target.value as HandoffDocumentKind })} className="form-control mt-1.5">
              {Object.entries(kindMeta).map(([kind, meta]) => <option key={kind} value={kind}>{t(meta.label)}</option>)}
            </select>
          </label>
          <label className="ui-field-label block">{t('所属文件夹')}
            <select value={draft.folder_code ?? ''} onChange={event => update({ folder_code: event.target.value || null })} className="form-control mt-1.5">
              <option value="">{t('文档库根目录')}</option>
              {missingFolder && <option disabled value={draft.folder_code ?? ''}>{draft.folder_code}</option>}
              {folders?.map(folder => <option key={folder.folder_code} value={folder.folder_code}>{systemFolderName(folder)}</option>)}
            </select>
          </label>
        </div>}
        {missingFolder && <p role="alert" className="ui-help">{t('该文件夹不存在或已归档，请从文档库重新选择。')}</p>}
        {!home && draft.kind === 'diagram' && <p className="ui-help">{t('使用 Markdown 的 Mermaid 代码块编写图表；需要 draw.io 或独立图源版本时，在项目的架构设计中创建。')}</p>}
        <label className="ui-field-label block">{t('文档标题')}
          <input autoFocus required value={draft.title} onChange={event => update({ title: event.target.value })} className="form-control mt-1.5 w-full" />
        </label>
        <label className="ui-field-label block">{t('摘要')}
          <textarea rows={2} value={draft.summary} onChange={event => update({ summary: event.target.value })}
            placeholder={t('说明这份文档解决什么协作问题，帮助 Agent 快速判断是否需要读取')} className="form-control mt-1.5 w-full resize-y leading-6" />
        </label>
        <MarkdownEditorField value={draft.content} onReading={setReading} onChange={content => update({ content })}
          onImport={(content, name) => update({ content, title: draft.title.trim() ? draft.title : name })}
          placeholder={home?.placeholder ?? (draft.kind === 'api' ? t(apiDocumentTemplate) : t('# 文档标题\n\n## 目标\n\n## 约定\n\n## 注意事项'))} />
        {base && <label className="ui-field-label block">{t('本次修订说明')}
          <input required value={changeSummary} onChange={event => setChangeSummary(event.target.value)}
            placeholder={t('说明本次更新的内容')} className="form-control mt-1.5 w-full" />
        </label>}
      </fieldset>
      {created && <p role="status" className="rounded-lg bg-cyan-50 p-3 text-sm text-cyan-900">
        {save.error ? t('文档已保存。重试只会更新首页绑定。') : t('文档已保存，正在绑定到首页。')}{' '}
        <a href={projectDocumentWorkspacePath(projectCode, created.document_code)} className="underline underline-offset-2">{t('打开已保存的文档')}</a>
      </p>}
      {save.error && !conflict && <p role="alert" className="break-words rounded-lg bg-rose-50 p-3 text-sm text-rose-700">
        {created && connectionFailed(save.error) ? t('暂时无法确认首页绑定结果，请先核对首页，再决定是否重试。') : userFacingError(save.error, 'write')}
      </p>}
    </div>
  </WorkspaceFormDialog>;
}
