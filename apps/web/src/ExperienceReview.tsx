import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, userFacingError } from './apiError';
import { conditionFields } from './ExperienceEvidenceFields';
import {
  experienceDetailKey, experienceKey, experienceStateLabel, matchesExperience, newExperienceEventId,
  readExperience, saveTestExperience, type ExperienceDraft, type ExperienceLocation, type ExperienceTarget,
} from './experienceApi';
import { t } from './i18n';
import { WorkspaceDialog, WorkspaceFormDialog } from './WorkspaceDialog';
import { agentMemoryWorkspacePath } from './workspaceRouting';

function ExperienceSummary({ draft }: { draft: ExperienceDraft }) {
  return <dl className="space-y-3 text-sm leading-6 [overflow-wrap:anywhere]">
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      {conditionFields.map(([key, label]) => <div key={key} className={key === 'symptom' ? 'col-span-2 sm:col-span-1' : ''}>
        <dt className="ui-meta">{t(label)}</dt>
        <dd>{draft.conditions[key]}</dd>
      </div>)}
    </div>
    <div><dt className="ui-meta">{t('经验建议')}</dt><dd className="whitespace-pre-wrap">{draft.recommendation}</dd></div>
    <div><dt className="ui-meta">{t('实际观察')}</dt><dd className="whitespace-pre-wrap">{draft.observation}</dd></div>
    <div><dt className="ui-meta">{t('证据')}</dt>
      {draft.evidence.map((item, index) => <dd key={index}>
        {t(item.kind === 'test_result' ? '测试结果' : '记忆来源')} · <code className="select-all text-xs">{item.source}</code>
        {item.quote !== draft.observation && <p className="whitespace-pre-wrap">{item.quote}</p>}
      </dd>)}
    </div>
  </dl>;
}

export function ExperienceAppendDialog({ location, code, draft, pending, error, onConfirm, onClose, clearError }: {
  location: ExperienceLocation; code: string; draft: ExperienceDraft; pending: boolean; error: unknown;
  onConfirm: (target: ExperienceTarget) => void; onClose: () => void; clearError: () => void;
}) {
  const current = useQuery({
    queryKey: [...experienceDetailKey(location, code), 'review'], gcTime: 0, staleTime: 0, retry: false,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: ({ signal }) => readExperience(location, code, signal),
  });
  const value = current.isSuccess ? current.data : undefined;
  const matches = value && matchesExperience(value, draft);
  const conflict = error instanceof ApiError && error.code === 'memory_experience_revision_conflict';
  const ready = !pending && !current.isFetching && matches && !conflict;
  function refresh() {
    clearError();
    void current.refetch();
  }
  return <WorkspaceDialog id="experience-append" title={t('核对已有的项目经验')}
    description={t('已有相同条件和建议的记录。本次证据尚未追加，请对照原有观察再确认。')}
    onClose={onClose} dismissDisabled={pending} size="wide" footer={<div className="flex flex-wrap justify-end gap-2">
      <button className="ui-button ui-button-secondary" type="button" onClick={onClose} disabled={pending}>{t('返回草稿')}</button>
      {conflict || current.isError
        ? <button className="ui-button ui-button-primary" type="button" disabled={current.isFetching || pending}
            onClick={refresh}>{t('核对最新修订')}</button>
        : <button className="ui-button ui-button-primary" type="button" disabled={!ready}
            onClick={() => { if (ready && value) onConfirm({ experience: value.experience, expectedRevision: value.revision }); }}>
            {t(pending ? '保存中…' : '确认追加证据')}
          </button>}
    </div>}>
    <div className="space-y-4 text-sm leading-6 [overflow-wrap:anywhere]">
      {current.isFetching && <p role="status" className="ui-help">{t('正在读取经验…')}</p>}
      {current.isError && <p role="alert" className="text-rose-700">{userFacingError(current.error)}</p>}
      {value && <section className="space-y-1 rounded-lg bg-slate-50 p-3">
        <h3 className="font-semibold">{t('已有观察')} · r{value.revision} · {t(experienceStateLabel[value.state])}</h3>
        <p className="ui-help">{value.experience} · {t('独立支持证据数')} {value.independentCount}</p>
        <p className="whitespace-pre-wrap">{value.observation || t('未填写')}</p>
        {!matches && <p role="alert" className="text-amber-800">{t('原有条件或建议已变更。请返回草稿重新核对。')}</p>}
      </section>}
      <section><h3 className="mb-2 font-semibold">{t('本次提交')}</h3><ExperienceSummary draft={draft} /></section>
      {error ? <p role="alert" className="text-rose-700">{userFacingError(error, 'write')}</p> : null}
    </div>
  </WorkspaceDialog>;
}

export function TestExperienceDialog({ location, projectName, draft, returnPath, onClose }: {
  location: ExperienceLocation; projectName?: string; draft: ExperienceDraft; returnPath: string; onClose: () => void;
}) {
  const client = useQueryClient();
  const [event] = useState(newExperienceEventId);
  const [review, setReview] = useState<string>();
  const save = useMutation({
    gcTime: 0, retry: false,
    mutationFn: (target?: ExperienceTarget) => saveTestExperience(location, draft,
      target ? `${event}.${target.experience}.${target.expectedRevision}` : event, target),
    onSuccess: () => {
      setReview(undefined);
      void client.invalidateQueries({ queryKey: experienceKey(location) });
    },
    onError: error => {
      if (error instanceof ApiError && error.existingExperience) setReview(error.existingExperience);
    },
  });
  const saved = save.data;
  if (saved) return <WorkspaceDialog id="test-experience-saved" title={t('项目经验已包含这条测试结果')}
    description={t('原始测试记录保持不变。')} onClose={onClose}>
    <div className="space-y-3 text-sm">
      <p role="status">{t(experienceStateLabel[saved.state])} · r{saved.revision} · {t('独立支持证据数')} {saved.independentCount}</p>
      {saved.recallPaused && <p className="ui-help">{t('项目已暂停向 Agent 推荐经验。你仍可在项目经验库中查看。')}</p>}
      <a className="ui-next-action" href={agentMemoryWorkspacePath(
        { projectCode: location.projectCode, agentReturnPath: returnPath },
        { view: 'experiences', experienceCode: saved.experience },
      )}>{t('查看这条项目经验')} →</a>
    </div>
  </WorkspaceDialog>;
  if (review) return <ExperienceAppendDialog location={location} code={review} draft={draft}
    error={save.error instanceof ApiError && save.error.existingExperience ? null : save.error}
    pending={save.isPending} onConfirm={target => save.mutate(target)} clearError={save.reset}
    onClose={() => { setReview(undefined); save.reset(); }} />;
  return <WorkspaceFormDialog id="test-experience" title={t('整理为项目经验')} size="wide"
    description={t('以下内容来自本次实测。确认后项目成员可见，是否推荐给 Agent 取决于项目设置和证据状态。')}
    onClose={onClose} onSubmit={() => save.mutate(undefined)} pending={save.isPending} dirty={false}
    submitLabel={t('保存到项目经验库')} submitDisabled={false}>
    <div className="space-y-4">
      <p className="rounded-lg bg-cyan-50 p-3 text-sm text-cyan-950 [overflow-wrap:anywhere]">
        {t('目标项目')} · {projectName && projectName + ' · '}{location.projectCode}
      </p>
      <ExperienceSummary draft={draft} />
      {save.error && <p className="text-sm text-rose-700" role="alert">{userFacingError(save.error, 'write')}</p>}
    </div>
  </WorkspaceFormDialog>;
}
