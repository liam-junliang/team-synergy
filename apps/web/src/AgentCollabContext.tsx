import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import type {
  A2AAdoptTarget, AdoptThreadConclusionInput, CollabThreadDetail, PublishPrivateExcerptInput,
} from '../../../packages/contracts/src/agent-network';
import { adoptThreadConclusion, agentCollabKey, getCollabThread, publishPrivateExcerpt } from './agentNetworkApi';
import { agentFieldClass } from './AgentRegistrationFields';
import { conditionFields, emptyEvidence, ExperienceEvidenceFields } from './ExperienceEvidenceFields';
import { experienceListKey, type ExperienceEvidence } from './experienceApi';
import { listProjects, listRequirementTopics, listTasks, type ProjectSummary } from './api';
import { t } from './i18n';
import { SkillError } from './SkillShared';
import { WorkspaceDialog } from './WorkspaceDialog';
import { agentCollabWorkspacePath, requirementWorkspacePath, taskWorkspacePath } from './workspaceRouting';

export const collabFieldClass = agentFieldClass;
export const collabQuietButton = 'rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:border-cyan-300 hover:text-cyan-900 focus-visible:outline-cyan-600 disabled:opacity-60';

const adoptionLabels: Record<A2AAdoptTarget, string> = {
  proposal: '提炼为需求议题提案', evidence: '关联为任务证据', experience: '沉淀至项目经验与记忆',
};

const adoptionReceipts: Record<A2AAdoptTarget, string> = {
  proposal: '已添加议题提案', evidence: '已关联任务证据', experience: '已提交经验采纳',
};

type ContextAction = 'publish' | 'publish-for-experience' | A2AAdoptTarget;
export type RefreshCollab = (detail?: CollabThreadDetail) => Promise<unknown>;

export function AgentCollabContext({ thread, userCode, project, highlighted, onHighlight, refresh }: {
  thread: CollabThreadDetail; userCode: string; project?: ProjectSummary; highlighted?: string;
  onHighlight: (code: string) => void; refresh: RefreshCollab;
}) {
  const [action, setAction] = useState<ContextAction>();
  const [publishedCode, setPublishedCode] = useState<string>();
  const privateThread = thread.visibility === 'private';
  const excerptCode = thread.excerpt_published_thread_code ?? publishedCode;
  const excerpt = useQuery({
    queryKey: [...agentCollabKey(userCode), 'excerpt', excerptCode],
    queryFn: ({ signal }) => getCollabThread(excerptCode ?? '', signal),
    enabled: privateThread && !!excerptCode,
    gcTime: 0,
  });
  const publicSource = privateThread ? (excerpt.isSuccess ? excerpt.data : undefined) : thread;
  const savedExperience = publicSource?.messages.find(message => message.kind === 'system_event' && message.protocol_meta === 'adopt.experience.saved')?.artifact_code;
  const curated = publicSource?.adopted_targets.includes('experience');
  const showAdoption = thread.can_viewer_adopt || (privateThread && (thread.can_viewer_publish_excerpt || !!excerptCode));
  const projectCode = thread.project_code;
  const task = thread.linked_task;

  function onPublished(detail: CollabThreadDetail) {
    setPublishedCode(detail.thread_code);
    setAction(action === 'publish-for-experience' ? 'experience' : undefined);
  }

  return <aside aria-label={t('委派拓扑与关联对象')} className="min-h-0 shrink-0 space-y-3 overflow-y-auto border-t border-slate-200 bg-slate-50 px-3 py-4 lg:w-64 lg:border-t-0 lg:border-l xl:w-80">
    <ContextCard title={t('委派与沟通拓扑')}>
      <Topology topology={thread.topology} highlighted={highlighted} onHighlight={onHighlight} />
    </ContextCard>
    <ContextCard title={t('关联项目对象')}>
      <ul className="space-y-1.5">
        {projectCode && task && <li><a href={taskWorkspacePath(projectCode, task.task_code)} className="block rounded-lg border border-slate-200 bg-slate-50 p-2.5 hover:border-cyan-300 hover:bg-cyan-50">
          <span className="block break-words text-sm font-semibold text-slate-900">{task.title} <span aria-hidden="true" className="text-cyan-800">↗</span></span>
          <code className="break-all text-[11px] text-slate-600">{task.task_code}</code>
        </a></li>}
        {projectCode && thread.linked_requirements.map(requirement => <li key={requirement.requirement_code}>
          <a href={requirementWorkspacePath(projectCode, { tab: 'checklist' })} className="block rounded-lg border border-slate-200 bg-slate-50 p-2.5 hover:border-cyan-300 hover:bg-cyan-50">
            <span className="block break-words text-xs font-semibold text-slate-800">{requirement.title} <span aria-hidden="true" className="text-cyan-800">↗</span></span>
            <code className="break-all text-[11px] text-slate-600">{requirement.requirement_code}</code>
          </a>
        </li>)}
        {projectCode && thread.topic_code && <li><a href={requirementWorkspacePath(projectCode, { tab: 'topics' })} className="block rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs font-semibold text-slate-800 hover:border-cyan-300 hover:bg-cyan-50">
          {t('需求议题')} <code className="break-all">{thread.topic_code}</code> ↗
        </a></li>}
      </ul>
      {!task && !thread.linked_requirements.length && !thread.topic_code && <p className="text-xs text-slate-500">{t('暂无关联对象。')}</p>}
    </ContextCard>
    {showAdoption && <ContextCard title={t('结论采纳')}>
      <div className="space-y-2">
        {privateThread && (excerptCode
          ? <div className="rounded-lg bg-emerald-50 px-2.5 py-2 text-xs font-semibold text-emerald-900" role="status">
            {publicSource?.project_code ? <a className="underline-offset-2 hover:underline" href={agentCollabWorkspacePath({ projectCode: publicSource.project_code }, { scope: 'public', threadCode: excerptCode })}>{t('查看已发布的摘录')} ↗</a> : t('结论摘录已发布。')}
          </div>
          : <ContextButton label={t('单向摘录结论发到任务卡')} onClick={() => setAction('publish')} />)}
        {thread.can_viewer_adopt && (['proposal', 'evidence'] as const).map(target => {
          const hasArtifact = thread.messages.some(message => message.kind === 'system_event' && message.protocol_meta === 'adopt.' + target
            && message.artifact_code && message.artifact_title !== '采纳回执');
          const receipt = thread.adopted_targets.includes(target) && hasArtifact ? t(adoptionReceipts[target]) : undefined;
          return <ContextButton key={target} label={t(adoptionLabels[target])} receipt={receipt} onClick={() => setAction(target)} />;
        })}
        {(publicSource?.can_viewer_adopt || (privateThread && !excerptCode && thread.can_viewer_publish_excerpt)) && <ContextButton
          label={t(curated ? '补充证据并存入经验库' : adoptionLabels.experience)}
          receipt={savedExperience ? t('已存入项目经验 {code}', { code: savedExperience })
            : curated && !publicSource?.can_viewer_propose_experience ? t(adoptionReceipts.experience) : undefined}
          onClick={() => setAction(privateThread && !excerptCode ? 'publish-for-experience' : 'experience')} />}
      </div>
    </ContextCard>}
    {(action === 'publish' || action === 'publish-for-experience') && <PublishDialog project={project} code={thread.thread_code} userCode={userCode}
      forExperience={action === 'publish-for-experience'} onClose={() => setAction(undefined)} onPublished={onPublished} refresh={refresh} />}
    {(action === 'proposal' || action === 'evidence' || action === 'experience') && publicSource?.can_viewer_adopt &&
      <AdoptionDialog target={action} thread={publicSource} userCode={userCode} onClose={() => setAction(undefined)} refresh={refresh} />}
  </aside>;
}

function ContextCard({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
    <h3 className="text-sm font-bold text-slate-900">{title}</h3>
    {children}
  </section>;
}

function ContextButton({ label, receipt, onClick }: { label: string; receipt?: string; onClick: () => void }) {
  return receipt
    ? <p role="status" className="rounded-lg bg-emerald-50 px-2.5 py-2 text-xs font-semibold text-emerald-900">{receipt}</p>
    : <button type="button" className={`${collabQuietButton} flex w-full items-center justify-between gap-2 text-left`} onClick={onClick}>{label}<span aria-hidden="true">→</span></button>;
}

const topologyEdgeLabel: Record<string, string> = {
  readonly_consult: '只读咨询', write_delegation: '写入委派', upstream_drift: '上游修订变更', excerpt_publish: '结论摘录',
};

function Topology({ topology, highlighted, onHighlight }: {
  topology: CollabThreadDetail['topology']; highlighted?: string; onHighlight: (code: string) => void;
}) {
  const marker = useId();
  const { nodes, edges } = topology;
  const centerX = 152;
  const nodeWidth = 166;
  const rowHeight = 56;
  const height = nodes.length * rowHeight + 8;
  const position = new Map(nodes.map((node, index) => [node.agent_code, 30 + index * rowHeight]));

  if (!nodes.length) return <p className="text-xs text-slate-500">{t('暂无分身拓扑。')}</p>;

  return <>
    <p className="text-xs text-slate-500">{t('选择分身以高亮它的发言。')}</p>
    <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50">
      <svg viewBox={`0 0 300 ${height}`} className="block w-full" role="group" aria-label={t('委派与沟通拓扑')}>
        <defs><marker id={marker} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0 0L10 5L0 10z" fill="#0891b2" />
        </marker></defs>
        {edges.map((edge, index) => {
          const from = position.get(edge.from_agent_code);
          const to = position.get(edge.to_agent_code);
          if (from === undefined || to === undefined) return null;
          const left = from < to;
          const nodeX = left ? centerX - nodeWidth / 2 : centerX + nodeWidth / 2;
          const laneX = left ? 19 + index % 5 * 8 : 280 - index % 5 * 8;
          const fromY = from + (from === to ? -8 : 0);
          const toY = to + (from === to ? 8 : 0);
          return <path key={edge.id} d={`M${nodeX} ${fromY}C${laneX} ${fromY},${laneX} ${toY},${nodeX} ${toY}`} fill="none" stroke="#0891b2"
            strokeWidth="1.7" strokeDasharray={edge.gate_status === 'pending' ? '4 3' : undefined} markerEnd={`url(#${marker})`}>
            <title>{t(topologyEdgeLabel[edge.label] ?? edge.label)}</title>
          </path>;
        })}
        {nodes.map((node, index) => {
          const y = 30 + index * rowHeight;
          const active = highlighted === node.agent_code;
          const label = node.handle || node.display_name;
          const presence = t(node.online ? '在线' : '离线');
          return <g key={node.agent_code} role="button" tabIndex={0} aria-pressed={active} aria-label={`${label} · ${node.owner_display_name} · ${presence}`}
            className="group cursor-pointer outline-none" onClick={() => onHighlight(node.agent_code)} onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onHighlight(node.agent_code); }
            }}>
            <title>{`${label} · ${node.owner_display_name} · ${presence}`}</title>
            <rect x={centerX - nodeWidth / 2} y={y - 17} width={nodeWidth} height="34" rx="8"
              className={active ? 'fill-cyan-100 stroke-cyan-600' : 'fill-white stroke-slate-300 group-hover:stroke-cyan-500 group-focus-visible:stroke-cyan-600'} strokeWidth="1.5" />
            <circle cx={centerX - nodeWidth / 2 + 13} cy={y} r="4" className={node.online ? 'fill-emerald-500' : 'fill-slate-400'} />
            <text x={centerX - nodeWidth / 2 + 23} y={y + 4} className="pointer-events-none fill-slate-900 text-[11px] font-semibold">{label.length > 22 ? `${label.slice(0, 21)}…` : label}</text>
          </g>;
        })}
      </svg>
    </div>
    <div className="flex flex-wrap gap-3 text-xs text-slate-600">
      <span><span aria-hidden="true" className="mr-1 inline-block h-2 w-2 rounded-full bg-emerald-500" />{t('在线')}</span>
      <span><span aria-hidden="true" className="mr-1 inline-block h-2 w-2 rounded-full bg-slate-400" />{t('离线')}</span>
      {edges.some(edge => edge.gate_status === 'pending') && <span><span aria-hidden="true" className="mr-1 inline-block w-3 align-middle border-b border-dashed border-cyan-700" />{t('待委派审批')}</span>}
    </div>
  </>;
}

function PublishDialog({ project, code, userCode, forExperience, onClose, onPublished, refresh }: {
  project?: ProjectSummary; code: string; userCode: string; forExperience: boolean;
  onClose: () => void; onPublished: (detail: CollabThreadDetail) => void; refresh: RefreshCollab;
}) {
  const [projectCode, setProjectCode] = useState(project?.capabilities?.write === false || project?.role === 'viewer' ? undefined : project?.code);
  const [destination, setDestination] = useState<'task' | 'topic'>('task');
  const projects = useQuery({
    queryKey: [...agentCollabKey(userCode), 'publish-projects'], queryFn: () => listProjects(), gcTime: 0,
  });
  const availableProjects = (projects.isSuccess ? projects.data : []).filter(item =>
    item.status === 'active' && (item.capabilities?.write ?? ['owner', 'admin', 'member'].includes(item.role)));
  const selectedProject = availableProjects.find(item => item.code === projectCode);
  const save = useMutation({
    mutationFn: (input: PublishPrivateExcerptInput) => publishPrivateExcerpt(code, input),
    onSuccess: async detail => { await refresh(detail); onPublished(detail); }, gcTime: 0,
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const projectTarget = form.get('project');
    const objectCode = form.get('destination');
    const summary = String(form.get('summary') ?? '').trim();
    if (typeof projectTarget !== 'string' || !projectTarget || typeof objectCode !== 'string' || !objectCode || !summary) return;
    save.mutate({ project_code: projectTarget, ...(destination === 'task' ? { task_code: objectCode } : { topic_code: objectCode }),
      title: String(form.get('title') ?? '').trim() || undefined, summary_markdown: summary, citations: [] });
  }

  return <WorkspaceDialog id="agent-collab-publish" title={t('单向发布结论摘录')}
    description={t(forExperience ? '先向项目发布一段摘录，然后确认经验采纳。' : '所填摘录将公开给目标项目成员，原始对话仅本人可见。')}
    onClose={onClose} dismissDisabled={save.isPending}>
    <form onSubmit={submit} className="space-y-3 text-sm">
      {forExperience && <p className="rounded-lg bg-indigo-50 p-2.5 text-xs text-indigo-900">{t('发布内容对项目成员可见。请只填写你愿意公开的结论。')}</p>}
      <label className="block font-semibold">{t('目标项目')}
        <select name="project" className={collabFieldClass} value={projectCode ?? ''} onChange={event => setProjectCode(event.target.value || undefined)} required disabled={save.isPending}>
          <option value="">{t('选择可写项目')}</option>
          {availableProjects.map(item => <option key={item.code} value={item.code}>{item.name}</option>)}
        </select>
      </label>
      <SkillError error={projects.error} />
      {projects.isError && <button type="button" className={collabQuietButton} onClick={() => void projects.refetch()}>{t('重试')}</button>}
      {projects.isLoading && <p role="status" className="text-xs text-slate-500">{t('正在读取目标项目…')}</p>}
      <label className="block font-semibold">{t('发布位置')}
        <select className={collabFieldClass} value={destination} onChange={event => setDestination(event.target.value === 'topic' ? 'topic' : 'task')} disabled={save.isPending}>
          <option value="task">{t('任务卡')}</option><option value="topic">{t('需求议题')}</option>
        </select>
      </label>
      {selectedProject && <DestinationField key={`${selectedProject.code}:${destination}`} kind={destination} projectCode={selectedProject.code} userCode={userCode} disabled={save.isPending} />}
      <label className="block font-semibold">{t('公开标题（可选）')}<input name="title" className={collabFieldClass} maxLength={160} disabled={save.isPending} /></label>
      <label className="block font-semibold">{t('公开结论摘要')}<textarea name="summary" className={collabFieldClass} rows={4} required maxLength={8000} disabled={save.isPending} /></label>
      <SkillError error={save.error} />
      <button type="submit" className="ui-button ui-button-primary" disabled={save.isPending || !selectedProject}>{t('确认公开发布')}</button>
    </form>
  </WorkspaceDialog>;
}

function AdoptionDialog({ target, thread, userCode, onClose, refresh }: {
  target: A2AAdoptTarget; thread: CollabThreadDetail; userCode: string;
  onClose: () => void; refresh: RefreshCollab;
}) {
  const queryClient = useQueryClient();
  const [curationOnly, setCurationOnly] = useState(false);
  const [evidence, setEvidence] = useState<ExperienceEvidence[]>([{ ...emptyEvidence }]);
  const canPropose = target === 'experience' && thread.can_viewer_propose_experience;
  const proposeExperience = canPropose && !curationOnly;
  const destination = target === 'proposal' ? 'topic' : target === 'evidence' ? 'task' : undefined;
  const linkedCode = destination === 'topic' ? thread.topic_code : thread.task_code;
  const save = useMutation({
    mutationFn: (input: AdoptThreadConclusionInput) => adoptThreadConclusion(thread.thread_code, input),
    onSuccess: async (detail, input) => {
      const updates = [refresh(detail)];
      if (input.experience && detail.project_code) {
        updates.push(queryClient.invalidateQueries({ queryKey: experienceListKey({ ownerCode: userCode, projectCode: detail.project_code, scope: 'project' }) }));
      }
      if (input.task_code) {
        updates.push(queryClient.invalidateQueries({ queryKey: ['task', input.task_code] }));
        updates.push(queryClient.invalidateQueries({ queryKey: ['tasks', detail.project_code] }));
      }
      if (input.topic_code) {
        updates.push(queryClient.invalidateQueries({ queryKey: ['requirement-topic', input.topic_code] }));
        updates.push(queryClient.invalidateQueries({ queryKey: ['requirement-topics', detail.project_code] }));
      }
      await Promise.all(updates);
      onClose();
    }, gcTime: 0,
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const code = form.get('destination');
    const field = (key: string) => String(form.get(key) ?? '').trim();
    const summary = field('summary');
    if (!summary || (destination && (typeof code !== 'string' || !code))) return;
    if (proposeExperience) {
      save.mutate({ target, summary, experience: {
        conditions: { system: field('system'), version: field('version'), symptom: field('symptom') },
        recommendation: field('recommendation'), observation: field('observation'),
        evidence: evidence.map(item => ({ ...item, source: item.source.trim(), quote: item.quote.trim() })),
      } });
      return;
    }
    save.mutate({ target, summary, ...(typeof code === 'string' && code ? (destination === 'topic' ? { topic_code: code } : { task_code: code }) : {}) });
  }

  return <WorkspaceDialog id="agent-collab-adopt" title={t(adoptionLabels[target])}
    description={t(proposeExperience ? '填写适用条件和原始证据。保存后可在项目经验库查看修订。'
      : target === 'experience' ? '提交结论供经验库整理，并在公开会话中生成采纳回执。' : '确认目标与摘要后，结论将作为正式项目资产写入。')}
    onClose={onClose} dismissDisabled={save.isPending}>
    <form onSubmit={submit} className="space-y-3 text-sm">
      {destination && thread.project_code && <DestinationField kind={destination} projectCode={thread.project_code} userCode={userCode}
        defaultCode={linkedCode ?? undefined} disabled={save.isPending} />}
      <label className="block font-semibold">{t('采纳摘要')}
        <textarea name="summary" className={collabFieldClass} rows={4} required maxLength={4000} disabled={save.isPending}
          defaultValue={canPropose ? thread.messages.find(message => message.protocol_meta === 'adopt.experience' && message.kind === 'system_event')?.content : undefined} />
      </label>
      {canPropose && !thread.adopted_targets.includes('experience') && <label className="flex items-center gap-2">
        <input type="checkbox" checked={curationOnly} disabled={save.isPending} onChange={event => setCurationOnly(event.target.checked)} />
        {t('仅提交摘要供整理')}
      </label>}
      {proposeExperience && <fieldset disabled={save.isPending} className="space-y-3">
        <legend className="font-semibold">{t('适用条件')}</legend>
        <div className="grid gap-2 sm:grid-cols-3">{conditionFields.map(([key, label, max]) => <label key={key} className="block font-semibold">
          {t(label)}<input name={key} className={collabFieldClass} required maxLength={max} />
        </label>)}</div>
        <label className="block font-semibold">{t('经验建议')}<textarea name="recommendation" className={collabFieldClass} required maxLength={800} /></label>
        <label className="block font-semibold">{t('实际观察')}<textarea name="observation" className={collabFieldClass} required maxLength={800} /></label>
        <ExperienceEvidenceFields evidence={evidence} onChange={setEvidence} />
      </fieldset>}
      <SkillError error={save.error} />
      <button type="submit" className="ui-button ui-button-primary" disabled={save.isPending}>{t('确认采纳')}</button>
    </form>
  </WorkspaceDialog>;
}

function DestinationField({ kind, projectCode, userCode, defaultCode, disabled }: {
  kind: 'task' | 'topic'; projectCode: string; userCode: string; defaultCode?: string; disabled: boolean;
}) {
  const options = useQuery({
    queryKey: [...agentCollabKey(userCode), 'destinations', kind, projectCode], gcTime: 0,
    queryFn: async () => kind === 'task' ? (await listTasks('', projectCode)).map(task => ({ code: task.code, title: task.title }))
      : (await listRequirementTopics(projectCode)).filter(topic => topic.status !== 'archived').map(topic => ({ code: topic.topic_code, title: topic.title })),
  });
  return <div className="space-y-2">
    <label className="block font-semibold">{t(kind === 'task' ? '目标任务' : '目标议题')}
      <select key={options.data ? 'loaded' : 'loading'} name="destination" className={collabFieldClass} required disabled={disabled}
        defaultValue={options.data?.some(item => item.code === defaultCode) ? defaultCode : ''}>
        <option value="">{t(options.isLoading ? '正在读取发布位置…' : kind === 'task' ? '选择任务' : '选择议题')}</option>
        {options.data?.map(item => <option key={item.code} value={item.code}>{item.title}</option>)}
      </select>
    </label>
    <SkillError error={options.error} />
    {options.isError && <button type="button" className={collabQuietButton} onClick={() => void options.refetch()}>{t('重试')}</button>}
    {options.data?.length === 0 && <p className="text-xs text-slate-500">{t('此项目暂无可用目标。')}</p>}
  </div>;
}
