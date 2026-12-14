import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';
import type { AgentSkills, AgentSkillsInput, EquippedSkill } from '../../../packages/contracts/src/agent-skills';
import { agentFleetKey, equipAgentSkills, readAgentSkills } from './agentNetworkApi';
import { safeCode } from './AgentStarter';
import { ApiError } from './apiError';
import { t } from './i18n';
import { CopyCommand, SkillError } from './SkillShared';
import { WorkspaceFormDialog } from './WorkspaceDialog';
import { agentWorkspacePath, type WorkspaceRoute } from './workspaceRouting';

function source(skill: EquippedSkill) {
  return t(skill.scope_type === 'platform' ? '平台内置' : skill.scope_type === 'team' ? '团队技能' : '项目技能');
}

function selectionHint(suggestion?: EquippedSkill, current?: EquippedSkill) {
  if (!suggestion) return t('所选版本在当前范围内不可用，请核对项目、共享状态和版本。');
  const version = { name: suggestion.name, revision: suggestion.revision };
  if (!current) return t('你在技能库中选择了 {name} v{revision}。核对上方的 Agent 后，打开「配置技能」勾选并保存。', version);
  if (current.revision === suggestion.revision) return t('已装备 {name} v{revision}。可在「配置技能」中更换版本或移除。', version);
  return t('你在技能库中选择了 {name} v{revision}，当前装备的是 v{current}。可在「配置技能」中更换版本。',
    { ...version, current: current.revision });
}

export function AgentEquipment({ agent, context, bound, refresh }: {
  agent: RegisteredAgentSummary; context: WorkspaceRoute; bound: boolean; refresh: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const project = bound ? context.projectCode : undefined;
  const skillKey = [...agentFleetKey(agent.owner_user_code), 'equipped', agent.agent_code, project];
  const client = useQueryClient();
  const result = useQuery({
    queryKey: skillKey, queryFn: ({ signal }) => readAgentSkills(agent.agent_code, project, signal),
    retry: false, gcTime: 0, refetchInterval: 30_000,
  });
  const state = result.isSuccess && !result.isPaused ? result.data : undefined;
  const library = agentWorkspacePath('skills', context);
  const current = state?.equipped.find(item => item.code === context.skillCode);
  const preferred = context.skillRevision ?? current?.revision;
  const suggestion = state?.available.find(item => item.code === context.skillCode &&
    (preferred === undefined || item.revision === preferred));
  return <section className="ui-surface space-y-5 p-4 sm:p-6">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 className="ui-section-title">{t('已装备技能')} {state && <span className="font-normal text-slate-500">· {state.equipped.length}</span>}</h3>
        <p className="ui-help mt-1">{t('启动时只载入技能清单。需要时，客户端按选定的版本读取说明。')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <a href={library} className="ui-button ui-button-secondary">{t('浏览技能库')} ↗</a>
        <button type="button" className="ui-button ui-button-primary" disabled={!state}
          onClick={() => { setEditing(true); setSaved(false); }}>{t('配置技能')}</button>
      </div>
    </header>
    {state && !saved && context.skillCode && <p className="text-sm text-indigo-900 [overflow-wrap:anywhere]">
      {selectionHint(suggestion, current)}
    </p>}
    {saved && <p role="status" className="text-sm text-teal-800">{t('已保存，新会话会读取最新清单。')}</p>}
    {!bound && <p className="rounded-xl bg-indigo-50 px-4 py-3 text-sm text-indigo-900">
      {t(context.projectCode ? '目前可以装备平台技能。在「连接与共享」中共享此 Agent 后，还能选择当前项目可用的技能。'
        : '平台技能可跨工作区使用。选择已共享的项目，还可以为它单独装备技能。')}
    </p>}
    {result.isPending && <p className="ui-help" role="status">{t('正在读取技能…')}</p>}
    {(result.isError || result.isPaused) && <div className="space-y-2"><SkillError error={result.error} />
      <button type="button" className="ui-button ui-button-secondary" onClick={() => void result.refetch()}>{t('重试')}</button></div>}
    {state && (state.equipped.length > 0 ? <div className="grid gap-3 lg:grid-cols-2">
      {state.equipped.map(skill => <article key={skill.code} className="min-w-0 rounded-xl border border-slate-200 p-4 [overflow-wrap:anywhere]">
        <div className="flex items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-indigo-100 text-lg font-bold text-indigo-800" aria-hidden="true">
            {skill.name[0]?.toUpperCase()}
          </span>
          <div className="min-w-0">
            <h4 className="text-base font-semibold">{skill.name}</h4>
            <p className="text-xs text-slate-500">{source(skill)} · v{skill.revision}</p>
          </div>
        </div>
        <div className="my-3"><SkillDescription text={skill.description} /></div>
        {safeCode(skill.code) && <CopyCommand command={`tsp agent skill ${skill.code} --revision ${skill.revision}`}
          compact copyLabel={t('复制读取命令')} />}
      </article>)}
    </div> : <div className="work-empty rounded-xl border border-dashed border-slate-200">
      <strong>{t('还没有装备技能')}</strong>
      <p>{t('从可访问的已发布版本中选择。技能标签只描述专长，不会自动安装技能。')}</p>
    </div>)}
    {state && editing && <ChooseSkills suggestion={suggestion} data={state} project={project} agent={agent} onClose={() => setEditing(false)}
      onSaved={async next => {
        client.setQueryData(skillKey, next);
        setEditing(false);
        setSaved(true);
        await refresh();
      }} />}
  </section>;
}

function SkillDescription({ text }: { text: string }) {
  if (text.length <= 165) return <p className="text-sm leading-6 text-slate-600">{text}</p>;
  return <details className="group text-sm leading-6 text-slate-600">
    <summary className="cursor-pointer list-none">
      <span className="group-open:hidden">{text.slice(0, 146)}… </span>
      <span className="text-xs font-medium text-indigo-800 group-open:hidden">{t('展开说明')}</span>
      <span className="hidden text-xs font-medium text-indigo-800 group-open:inline">{t('收起说明')}</span>
    </summary>
    {text}
  </details>;
}

function ChooseSkills({ suggestion, data, project, agent, onClose, onSaved }: {
  suggestion?: EquippedSkill;
  data: AgentSkills; project?: string; agent: RegisteredAgentSummary;
  onClose: () => void; onSaved: (result: AgentSkills) => Promise<void>;
}) {
  const [base] = useState(data);
  const [search, setSearch] = useState(suggestion?.name ?? '');
  const [selected, setSelected] = useState(() => new Map(base.equipped.map(skill => [skill.code, skill.revision])));
  const [removeUnavailable, setRemoveUnavailable] = useState(false);
  const save = useMutation({
    mutationFn: (input: AgentSkillsInput) => equipAgentSkills(agent.agent_code, project, input),
    onSuccess: onSaved, retry: false, gcTime: 0,
  });
  const limitReached = save.error instanceof ApiError && save.error.code === 'agent_skill_limit';
  const overLimit = selected.size > 64;
  const dirty = selected.size !== base.equipped.length || base.equipped.some(item => selected.get(item.code) !== item.revision);
  const grouped = new Map<string, EquippedSkill[]>();
  for (const skill of data.available) {
    const items = grouped.get(skill.code) ?? [];
    items.push(skill);
    grouped.set(skill.code, items);
  }
  const stale = data.revision !== base.revision ||
    Array.from(selected).some(([code, revision]) => !grouped.get(code)?.some(skill => skill.revision === revision)) ||
    (save.error instanceof ApiError && ['agent_revision_conflict', 'agent_skill_unavailable'].includes(save.error.code));
  function toggle(code: string, revision?: number) {
    const next = new Map(selected);
    if (revision === undefined) next.delete(code);
    else next.set(code, revision);
    setSelected(next);
  }
  const matching = Array.from(grouped.values()).filter(list => list.some(item =>
    [item.name, item.description, item.code, source(item)].join(' ').toLowerCase().includes(search.trim().toLowerCase())));
  return <WorkspaceFormDialog id="agent-equipment" size="wide" dirty={dirty} title={t('配置技能')}
    description={t('为 {name} 选择已发布的版本。平台技能随 Agent 使用，项目技能仅在当前项目生效。', { name: agent.display_name })}
    submitLabel={t('保存技能')} submitDisabled={!dirty || stale || overLimit} pending={save.isPending}
    leading={<span className="text-sm text-slate-600">{t('已选 {count} 项', { count: selected.size })}</span>}
    onSubmit={() => save.mutate({
      base_revision: base.revision, skills: Array.from(selected, ([code, revision]) => ({ code, revision })),
      ...(limitReached && removeUnavailable && { remove_unavailable: true }),
    })} onClose={onClose}>
    <div className="grid min-w-0 gap-3">
      <input type="search" className="form-control" aria-label={t('搜索技能')} placeholder={t('搜索名称、描述或编码')}
        value={search} onChange={event => setSearch(event.target.value)} />
      {stale ? <p role="alert" className="text-sm text-rose-700">{t('可用技能或 Agent 已变化，请关闭后重新选择。')}</p> :
        overLimit || limitReached ? <div className="space-y-2 rounded-xl bg-amber-50 p-3 text-sm leading-6 text-amber-950">
          <p role="alert">{t('每个 Agent 在所有项目中合计最多装备 64 项技能。')}</p>
          {limitReached && <label className="flex cursor-pointer items-start gap-2">
            <input className="mt-1 size-4 shrink-0 accent-indigo-700" type="checkbox" checked={removeUnavailable}
              onChange={event => setRemoveUnavailable(event.target.checked)} />
            <span>{t('保存时一并移除其他项目中已失效的技能选择。恢复访问或共享后，需重新装备。')}</span>
          </label>}
        </div> : <SkillError error={save.error} />}
      {!matching.length && <p className="work-empty">{t('暂无匹配技能')}</p>}
      {matching.map(versions => {
        const code = versions[0].code;
        const chosen = selected.get(code);
        const preferred = suggestion?.code === code ? suggestion.revision : undefined;
        const skill = versions.find(item => item.revision === (chosen ?? preferred)) ?? versions[0];
        return <div key={code} className={`flex flex-wrap items-start gap-3 rounded-xl border p-4 ${chosen ? 'border-indigo-300 bg-indigo-50/50' : 'border-slate-200'}`}>
          <label className="flex min-w-0 flex-[1_1_240px] cursor-pointer items-start gap-3 [overflow-wrap:anywhere]">
            <input className="mt-0.5 size-4 shrink-0 accent-indigo-700" type="checkbox" aria-label={skill.name} checked={chosen !== undefined}
              onChange={event => toggle(code, event.target.checked ? skill.revision : undefined)} />
            <span className="text-sm">
              <strong>{skill.name}</strong> <span className="text-xs text-slate-500"> · {source(skill)}</span>
            </span>
          </label>
          {versions.length === 1 ? <span className="text-xs font-semibold text-slate-600">v{skill.revision}</span> :
            <select className="form-control !w-auto" aria-label={t('选择 {name} 的版本', { name: skill.name })}
              value={skill.revision} onChange={event => toggle(code, Number(event.target.value))}>
              {versions.map(v => <option key={v.revision} value={v.revision}>
                {v.revision === preferred ? t('v{revision}（技能库所选）', { revision: v.revision }) : 'v' + v.revision}
              </option>)}
            </select>}
          <div className="w-full pl-7 [overflow-wrap:anywhere]"><SkillDescription text={skill.description} /></div>
        </div>;
      })}
    </div>
  </WorkspaceFormDialog>;
}
