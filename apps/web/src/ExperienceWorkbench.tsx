import { useEffect, useImperativeHandle, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isPublicCode } from '../../../packages/contracts/src/public-code';
import { ApiError } from './apiError';
import { conditionFields, emptyEvidence, ExperienceEvidenceFields } from './ExperienceEvidenceFields';
import { formatDateTime, t } from './i18n';
import { useDraftGuard } from './useDraftGuard';
import { agentCollabWorkspacePath, agentFleetWorkspacePath, testingWorkspacePath, testResultWorkspacePath, type AgentWorkspaceContext } from './workspaceRouting';
import { experienceDetailKey, experienceEvidenceLabel, experienceHistory, experienceHistoryKey, experienceListKey, listExperiences, manageExperience, readExperience,
  experienceStateLabel as stateLabel, newExperienceEventId,
  type ExperienceConditions, type ExperienceEvidence, type ExperienceLocation, type ExperienceManageInput, type ExperienceView } from './experienceApi';

type DraftGuard = RefObject<(() => boolean) | null>;
type ExperienceNavigation = {
  experienceCode?: string | null;
  onExperienceChange?: (code?: string) => boolean | void;
  draftGuard?: DraftGuard;
};
const stateDetail = {
  clue: '独立支持证据不足，使用前请进一步验证。',
  verified: '至少两项独立证据支持，且仍在复核期限内。只在条件相符时参考。',
  needs_review: '实测结果有分歧、存在反证或已到复核期限。请核对当前证据。',
  withdrawn: '已停止用于 Agent 检索。',
} as const;
const stateStyle = { clue: 'bg-slate-100 text-slate-700', verified: 'bg-emerald-50 text-emerald-900',
  needs_review: 'bg-amber-50 text-amber-900', withdrawn: 'bg-slate-100 text-slate-700' } as const;
const operationLabel = { correct: '纠正经验', withdraw: '撤回经验', restore: '恢复经验' } as const;
const causeLabel = { propose: '自动提出', record: '追加实测', correct: '人工纠正', withdraw: '撤回经验', restore: '恢复经验', reconcile: '重新核验' } as const;
type Operation = ExperienceManageInput['operation'];
type EditPayload = Omit<ExperienceManageInput, 'eventId'>;
const inputStyle = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100';
const card = 'rounded-xl border border-slate-200 bg-white p-4';
const experiencePageSize = 100;
const managementSnapshot = (value: ExperienceView) => value.state === 'withdrawn' || !value.evidence.some(row => row.outcome === 'support' && !row.requiresReview);

function evidencePath(projectCode: string | undefined, item: ExperienceView['evidence'][number] & { readable?: boolean }) {
  if (item.kind !== 'test_result' || item.readable === false || !isPublicCode(projectCode)
    || !isPublicCode(item.executionCode) || !isPublicCode(item.source)) return;
  return testResultWorkspacePath(projectCode, item.executionCode, item.source);
}

export function ExperienceDetails({ value, projectCode }: { value: ExperienceView; projectCode?: string }) {
  return <div className="space-y-3 text-sm text-slate-700">
    <div className="flex flex-wrap items-center gap-2 text-xs"><span className={`rounded px-2 py-1 font-medium ${stateStyle[value.state]}`}>{t(stateLabel[value.state])}</span>
      <span>{t('修订 r{revision}', { revision: String(value.revision) })}</span>
      <details className="min-w-0 text-slate-600 open:basis-full">
        <summary className="cursor-pointer text-cyan-800">{t('查看编号')}</summary>
        <dl className="mt-2 space-y-1">
          <div><dt className="inline">{t('经验编号')} </dt><dd className="inline"><code className="select-all [overflow-wrap:anywhere]">{value.experience}</code></dd></div>
          <div><dt className="inline">{t('修订编号')} </dt><dd className="inline"><code className="select-all [overflow-wrap:anywhere]">{value.source}</code></dd></div>
        </dl>
      </details>
    </div>
    <p className="text-xs text-slate-600">{t(stateDetail[value.state])}</p>
    {!value.evidence.length && <p className="text-slate-500">{t('当前没有可读取的证据。')}</p>}
    <dl className="space-y-2">{value.conditions.system && <div><dt className="font-semibold">{t('适用条件')}</dt><dd className="grid gap-2 sm:grid-cols-3">{conditionFields.map(([key, label]) => <span key={key} className="break-words"><span className="text-slate-500">{t(label)} </span>{value.conditions[key]}</span>)}</dd></div>}
      {value.recommendation && <div><dt className="font-semibold">{t('经验建议')}</dt><dd className="whitespace-pre-wrap break-words">{value.recommendation}</dd></div>}
      {value.observation && <div><dt className="font-semibold">{t('实际观察')}</dt><dd className="whitespace-pre-wrap break-words">{value.observation}</dd></div>}
      {value.evidence.length > 0 && <div><dt className="font-semibold">{t('证据')}</dt><dd><ul className="space-y-2">{value.evidence.map((item, index) => {
        const href = value.scope === 'project' ? evidencePath(projectCode, item) : undefined;
        return <li className="rounded-lg bg-slate-50 p-2" key={`${item.source}:${index}`}>
          <p className="flex flex-wrap items-center justify-between gap-x-2 text-xs">
            <span>{t(item.kind === 'test_result' ? '测试结果' : '记忆来源')} · {t(experienceEvidenceLabel(item))} · <code className="select-all [overflow-wrap:anywhere]">{item.source}</code></span>
            {href && <a className="ui-context-action" href={href} aria-label={`${t('查看测试结果')} ${item.source}`}>{t('查看测试结果')}</a>}
          </p>
          <blockquote className="mt-1 whitespace-pre-wrap break-words">{item.quote}</blockquote>
        </li>;
      })}</ul></dd></div>}
      <div className="flex flex-wrap gap-x-4 text-xs text-slate-500"><div><dt className="inline">{t('独立支持证据数')} </dt><dd className="inline">{value.independentCount}</dd></div><div><dt className="inline">{t('复核期限')} </dt><dd className="inline">{formatDateTime(value.reviewAt)}</dd></div></div>
      {value.reason && <div><dt className="font-semibold">{t('修订原因')}</dt><dd className="whitespace-pre-wrap break-words">{value.reason}</dd></div>}
    </dl>
  </div>;
}

export function ExperienceEditor({ value, operation, onSave, onCancel, draftGuard }: {
  value: ExperienceView; operation: Operation; onSave: (input: ExperienceManageInput) => Promise<void>; onCancel: () => void;
  draftGuard?: DraftGuard;
}) {
  const [opened] = useState(value);
  const [conditions, setConditions] = useState<ExperienceConditions>(value.conditions);
  const [recommendation, setRecommendation] = useState(value.recommendation);
  const [observation, setObservation] = useState(value.observation);
  const hasEvidence = value.evidence.length > 0;
  const [evidence, setEvidence] = useState<ExperienceEvidence[] | null>(() => hasEvidence ? null : [{ ...emptyEvidence }]);
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<'conflict' | 'failed' | null>(null);
  const inFlight = useRef(false);
  const attempt = useRef<{ payload: string; eventId: string } | undefined>(undefined);
  const stale = !value.canManage || opened.experience !== value.experience || opened.scope !== value.scope || opened.source !== value.source || opened.revision !== value.revision;
  const conditionsChanged = conditionFields.some(([key]) => conditions[key].trim() !== value.conditions[key]);
  const recommendationChanged = recommendation.trim() !== value.recommendation;
  const observationChanged = observation.trim() !== value.observation;
  const changed = conditionsChanged || recommendationChanged || observationChanged || evidence !== null;
  const blocked = pending || stale || error === 'conflict' || !reason.trim() || (operation === 'correct' && !changed);
  const dirty = !!reason || conditions !== opened.conditions || recommendation !== opened.recommendation || observation !== opened.observation
    || !!evidence?.some(row => row.quote || row.source);
  const { confirmDiscard, markSaved } = useDraftGuard(dirty, t('当前经验草稿尚未保存，确定要离开吗？'));
  useImperativeHandle(draftGuard, () => confirmDiscard, [confirmDiscard]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || blocked) return;
    const input: EditPayload = { scope: opened.scope, experience: opened.experience, expectedRevision: opened.revision, operation, reason: reason.trim() };
    if (operation !== 'withdraw') {
      const nextConditions = { system: conditions.system.trim(), version: conditions.version.trim(), symptom: conditions.symptom.trim() };
      if (!Object.values(nextConditions).every(Boolean) || !recommendation.trim() || (!hasEvidence && !observation.trim())) return;
      if (conditionsChanged) input.conditions = nextConditions;
      if (recommendationChanged) input.recommendation = recommendation.trim();
      if (observationChanged) input.observation = observation.trim();
      if (evidence) {
        input.evidence = evidence.map(item => ({ ...item, source: item.source.trim(), quote: item.quote.trim() }));
        if (input.evidence.some(item => item.source.length !== 20 || !item.quote)) return;
      }
    }
    const payload = JSON.stringify(input);
    if (attempt.current?.payload !== payload) attempt.current = { payload, eventId: newExperienceEventId() };
    inFlight.current = true; setPending(true); setError(null);
    try { await onSave({ ...input, eventId: attempt.current.eventId }); markSaved(); }
    catch (failure) { setError(failure instanceof ApiError && failure.status === 409 ? 'conflict' : 'failed'); }
    finally { inFlight.current = false; setPending(false); }
  }
  return <form aria-label={t(operationLabel[operation])} onSubmit={event => void submit(event)} className="mt-4 space-y-3 rounded-lg border border-cyan-200 bg-cyan-50/40 p-3">
    <h3 className="font-semibold text-slate-900">{t(operationLabel[operation])}</h3>
    {operation !== 'withdraw' && <fieldset disabled={pending} className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">{conditionFields.map(([key, label, max]) => <label key={key} className="text-xs font-medium">{t(label)}
        <input className={inputStyle} required maxLength={max} value={conditions[key]} onChange={event => setConditions(previous => ({ ...previous, [key]: event.target.value }))} />
      </label>)}</div>
      <label className="block text-xs font-medium">{t('经验建议')}<textarea className={inputStyle} rows={3} maxLength={800} required value={recommendation} onChange={event => setRecommendation(event.target.value)} /></label>
      <label className="block text-xs font-medium">{t('实际观察')}<textarea className={inputStyle} rows={3} maxLength={800} required={!hasEvidence} value={observation} onChange={event => setObservation(event.target.value)} /></label>
      {evidence ? <div className="space-y-2"><p className="text-xs text-slate-600">{t('提供能支持本次修订的原始来源。')}</p>
        <ExperienceEvidenceFields evidence={evidence} onChange={setEvidence} />
        {hasEvidence && <button className="ui-context-action" type="button" onClick={() => setEvidence(null)}>{t('保留原证据')}</button>}</div> : <button className="ui-context-action" type="button" onClick={() => setEvidence([{ ...emptyEvidence }])}>{t('更换支持证据')}</button>}
    </fieldset>}
    {operation === 'withdraw' && <p className="text-sm text-slate-600">{t('撤回后，经验将停止出现在 Agent 检索中，已授权的管理者仍可查看历史。')}</p>}
    <label className="block text-xs font-medium">{t('修订原因')}<textarea className={inputStyle} rows={2} required maxLength={500} disabled={pending} value={reason} onChange={event => setReason(event.target.value)} /></label>
    {(stale || error === 'conflict') && <p role="alert" className="text-sm text-amber-900">{t('当前修订或权限已变化，请关闭表单并核对最新经验。')}</p>}
    {error === 'failed' && <p role="alert" className="text-sm text-rose-700">{t('经验更新失败，请核对证据或稍后重试。')}</p>}
    <div className="flex flex-wrap gap-2"><button type="submit" className="ui-button ui-button-primary" disabled={blocked}>{t(pending ? '正在保存…' : '确认并保存')}</button><button type="button" className="ui-button ui-button-secondary" disabled={pending} onClick={() => { if (confirmDiscard()) onCancel(); }}>{t('取消')}</button></div>
  </form>;
}

function ExperienceRecord({ location, value, cursor, useListRecord, writeEnabled, onChanged, draftGuard }: {
  location: ExperienceLocation; value: ExperienceView; cursor?: string; writeEnabled: boolean; onChanged: () => void;
  useListRecord: boolean; draftGuard?: DraftGuard;
}) {
  const [operation, setOperation] = useState<Operation | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [message, setMessage] = useState('');
  const active = useRef(false);
  const client = useQueryClient();
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const history = useQuery({ queryKey: experienceHistoryKey(location, value.experience), enabled: showHistory && value.canManage, retry: false,
    queryFn: ({ signal }) => experienceHistory(location, value.experience, signal) });
  async function save(input: ExperienceManageInput) {
    const key = experienceDetailKey(location, value.experience);
    const listKey = experienceListKey(location);
    const current = useListRecord ? client.getQueryData<ExperienceView[]>(experienceListKey(location, cursor))?.find(item => item.experience === value.experience)
      : client.getQueryData<ExperienceView>(key);
    if (!writeEnabled || !active.current || !current?.canManage || input.experience !== current.experience || input.scope !== location.scope || input.expectedRevision !== current.revision) {
      throw new ApiError('experience_revision_conflict', '当前经验已变化。', 409);
    }
    let next: ExperienceView;
    try { next = await manageExperience(location, input); }
    catch (error) { if (error instanceof ApiError && error.status === 409) onChanged(); throw error; }
    client.setQueryData(key, next);
    client.setQueriesData<ExperienceView[]>({ queryKey: listKey }, rows => rows?.map(item => item.experience === next.experience ? next : item));
    await Promise.all([
      client.invalidateQueries({ queryKey: listKey }),
      client.invalidateQueries({ queryKey: experienceHistoryKey(location, value.experience) }),
      ...(managementSnapshot(next) ? [client.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' })] : []),
    ]);
    if (active.current) { setOperation(null); setMessage('已保存经验的新修订。'); }
  }
  const operations: Operation[] = value.state === 'withdrawn' ? ['restore'] : ['correct', 'withdraw'];
  const projectCode = location.scope === 'project' ? location.projectCode : undefined;
  return <div className={card}>
    <ExperienceDetails value={value} projectCode={projectCode} />
    {message && <p className="mt-2 text-sm text-cyan-800" role="status">{t(message)}</p>}
    <div className="mt-3 flex flex-wrap gap-2">
      {value.canManage && <button type="button" className="ui-context-action" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>{t('历史修订')}</button>}
      {writeEnabled && value.canManage && !operation && operations.map(item => <button key={item} type="button" className="ui-context-action" onClick={() => { setMessage(''); setOperation(item); }}>{t(operationLabel[item])}</button>)}
    </div>
    {writeEnabled && operation && <ExperienceEditor key={operation} value={value} operation={operation} draftGuard={draftGuard} onSave={save} onCancel={() => setOperation(null)} />}
    {value.canManage && showHistory && <section className="mt-3 space-y-2" aria-label={t('历史修订')}>
      {history.isPending ? <p role="status">{t('正在读取历史修订…')}</p> : history.error ? <p role="alert">{t('历史修订暂时不可读取。')}</p>
        : history.data.map(row => <details key={row.source} className="rounded-lg border border-slate-200 p-2"><summary className="cursor-pointer text-sm">{t('修订 r{revision}', { revision: String(row.revision) })}{row.createdAt ? ` · ${formatDateTime(row.createdAt)}` : ''} · {t(stateLabel[row.state])}{row.cause && ` · ${t(causeLabel[row.cause])}`}</summary><div className="mt-2"><ExperienceDetails value={row} projectCode={projectCode} /></div></details>)}
    </section>}
  </div>;
}

function ExperienceScopeWorkbench({ location, writeEnabled, experienceCode, onExperienceChange, draftGuard }:
  ExperienceNavigation & { location: ExperienceLocation & AgentWorkspaceContext; writeEnabled: boolean }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [cursors, setCursors] = useState<string[]>([]);
  const detailPanel = useRef<HTMLDivElement>(null);
  const cursor = cursors.at(-1);
  const list = useQuery({ queryKey: experienceListKey(location, cursor), queryFn: ({ signal }) => listExperiences(location, signal, cursor), retry: false });
  const rows = list.data ?? [];
  const linked = experienceCode !== undefined;
  // A public link identifies a root, not a row on this page. Only plain browsing defaults to the first row.
  const current = linked ? rows.find(item => item.experience === experienceCode) : rows.find(item => item.experience === selected) ?? rows[0];
  const root = (linked ? experienceCode : current?.experience) ?? '';
  const managed = current && managementSnapshot(current) ? current : undefined;
  const detail = useQuery({ queryKey: experienceDetailKey(location, root), retry: false,
    enabled: !list.error && !!root && !managed, queryFn: ({ signal }) => readExperience(location, root, signal) });
  const shown = managed ?? (!detail.error && detail.data?.experience === root && detail.data.scope === location.scope ? detail.data : undefined);
  useEffect(() => {
    if (linked && detailPanel.current && window.matchMedia('(max-width: 1023px)').matches) {
      detailPanel.current.scrollIntoView({ block: 'start' });
    }
  }, [linked, root, list.isPending]);
  function select(code?: string) {
    if (onExperienceChange && (linked || code)) return onExperienceChange(code) !== false;
    if (draftGuard?.current?.() === false) return false;
    setSelected(code ?? null);
    return true;
  }
  const nextCursor = rows.length === experiencePageSize ? rows.at(-1)?.experience : undefined;
  const navigation = (cursors.length > 0 || nextCursor) && <nav className="flex justify-end gap-2" aria-label={t('经验列表')}>
    <button type="button" className="ui-context-action" disabled={!cursor} onClick={() => { if (select()) setCursors(items => items.slice(0, -1)); }}>{t('上一页')}</button>
    <button type="button" className="ui-context-action" disabled={!nextCursor} onClick={() => { if (nextCursor && select()) setCursors(items => [...items, nextCursor]); }}>{t('下一页')}</button>
  </nav>;
  const back = linked && <button type="button" className="ui-context-action mb-2" onClick={() => select()}>{t('返回经验列表')}</button>;
  if (experienceCode === null) return <div className={card} role="alert">{back}<p>{t('经验链接无效，请返回列表重新选择。')}</p></div>;
  if (list.isPending) return <>{back}{navigation}<p className={card} role="status">{t('正在读取经验…')}</p></>;
  if (list.error) return <>{back}{navigation}<div className={card} role="alert"><p>{t('经验暂时不可读取。')}</p><button type="button" className="ui-context-action mt-2" onClick={() => void list.refetch()}>{t('重试')}</button></div></>;
  if (!root && cursor) return <>{navigation}<p className={card}>{t('没有更多经验。')}</p></>;
  if (!root) return <section className={card}>
    <h3 className="ui-section-title">{t('此范围暂无经验。')}</h3>
    {!writeEnabled ? <p className="ui-help mt-2">{t('当前服务未启用经验写入。')}</p>
      : location.scope === 'project' ? <>
        <p className="ui-help mt-2">{t('可以从项目协作记录开始。有采纳权限的成员可选取结论，补充适用条件和原始证据，再存入项目经验。')}</p>
        <div className="mt-3 flex flex-wrap gap-3">
          <a className="ui-next-action" href={agentCollabWorkspacePath(location)}>{t('查看协作记录')} →</a>
          <a className="ui-next-action" href={testingWorkspacePath(location.projectCode, 'executions')}>{t('查看测试执行')} →</a>
        </div>
      </> : <>
        <p className="ui-help mt-2">{t('授权个人经验写入后，可让 Agent 用 propose_experience 记录实际观察。提交前请核对来源和个人范围。')}</p>
        <a className="ui-next-action mt-3 inline-block" href={agentFleetWorkspacePath(location, { drawer: 'connect' })}>{t('查看接入与授权')} →</a>
      </>}
  </section>;
  return <div className="space-y-3">{navigation}<div className={`grid items-start gap-3 ${rows.length ? 'lg:grid-cols-[minmax(15rem,1fr)_2fr]' : ''}`}>
    {!!rows.length && <ul className={card} aria-label={t('经验列表')}>{rows.map(item => <li key={item.experience}><button type="button" aria-pressed={item.experience === root} onClick={() => select(item.experience)}
      className={`block w-full space-y-1 rounded-lg px-2 py-2 text-left text-sm ${root === item.experience ? 'bg-cyan-50 text-cyan-900' : 'text-slate-700 hover:bg-slate-50'}`}>
      <span className="block break-words font-medium">{item.conditions.system ? `${item.conditions.system} · ${item.conditions.version}` : item.experience}</span>{item.conditions.symptom && <span className="block break-words">{item.conditions.symptom}</span>}<span className="text-xs text-slate-500">{t(stateLabel[item.state])} · r{item.revision}</span>
    </button></li>)}</ul>}
    <div ref={detailPanel} className={`min-w-0 ${linked ? 'order-first scroll-mt-3 lg:order-last' : ''}`}>{back}{shown
      ? <ExperienceRecord key={`${root}:${writeEnabled}`} location={location} value={shown} cursor={cursor} useListRecord={!!managed} writeEnabled={writeEnabled} draftGuard={draftGuard}
        onChanged={() => { void list.refetch(); if (!managed) void detail.refetch(); }} />
      : detail.error ? <div className={card} role="alert"><p>{t('所选经验暂时不可读取。')}</p>
        <button type="button" className="ui-context-action mt-2" disabled={detail.isFetching} onClick={() => void detail.refetch()}>{t('重试')}</button></div>
      : <p className={card} role="status">{t('正在读取经验…')}</p>}</div>
  </div></div>;
}

export function ExperienceWorkbench({ ownerCode, projectCode, teamCode, agentReturnPath, writeEnabled, projectPolicy, experienceCode: initialCode, onExperienceChange, draftGuard }:
  Omit<ExperienceLocation, 'scope'> & AgentWorkspaceContext & ExperienceNavigation & { writeEnabled: boolean; projectPolicy?: ReactNode }) {
  const localGuard = useRef<(() => boolean) | null>(null);
  const guard = draftGuard ?? localGuard;
  const [localScope, setScope] = useState<ExperienceView['scope']>('project');
  const [localCode, setLocalCode] = useState(initialCode);
  const experienceCode = onExperienceChange ? initialCode : localCode;
  const scope = experienceCode !== undefined ? 'project' : localScope;
  const location = { ownerCode, projectCode, scope, teamCode, agentReturnPath };
  function selectProjectExperience(code?: string) {
    if (onExperienceChange) {
      if (onExperienceChange(code) === false) return false;
    } else {
      if (guard.current?.() === false) return false;
      setLocalCode(code);
    }
    setScope('project');
    return true;
  }
  function selectScope(next: ExperienceView['scope']) {
    if (experienceCode !== undefined ? selectProjectExperience() === false : guard.current?.() === false) return;
    setScope(next);
  }
  return <div className="space-y-3">
    <label className="flex items-center gap-2 text-sm text-slate-700">{t('经验范围')}<select className="rounded-lg border border-slate-300 bg-white px-3 py-2" value={scope} onChange={event => selectScope(event.target.value as ExperienceView['scope'])}>
      <option value="project">{t('项目经验')}</option><option value="personal">{t('个人经验')}</option>
    </select></label>
    {scope === 'project' && projectPolicy}
    <ExperienceScopeWorkbench key={`${ownerCode}:${projectCode}:${scope}`} location={location} writeEnabled={writeEnabled} draftGuard={guard}
      experienceCode={experienceCode} onExperienceChange={scope === 'project' && (onExperienceChange || initialCode !== undefined) ? selectProjectExperience : undefined} />
  </div>;
}
