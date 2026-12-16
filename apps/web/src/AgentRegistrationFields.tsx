import {
  AGENT_HARNESS_KINDS, AGENT_INBOUND_POLICIES, AGENT_PROFILES, CreateRegisteredAgentInputSchema,
  type AgentHarnessKind, type AgentInboundPolicy, type AgentProfile, type AgentWakeSessionMode, type CreateRegisteredAgentInput,
  type RegisteredAgentSummary, type UpdateRegisteredAgentInput,
} from '../../../packages/contracts/src/agent-network';
import { useId, useRef, useState } from 'react';
import { portraitLabels } from './agentPortrait';
import { t } from './i18n';

export const agentHarnessLabels: Record<AgentHarnessKind, string> = {
  antigravity: 'Antigravity',
  claudecode: 'Claude Code',
  codex: 'Codex',
  dsh: 'DSH',
  opencode: 'OpenCode',
  remote_a2a: '远程 A2A',
  custom: '其他客户端',
};

export const agentProfileLabels: Record<AgentProfile, string> = {
  general: '自由协作',
  planner: '规划拆解',
  builder: '研发实现',
  verifier: '独立审查',
};

export const agentInboundPolicyLabels: Record<AgentInboundPolicy, string> = {
  auto_readonly: '自动应答只读咨询',
  confirm_write: '写入或耗时委派需确认',
  inbox_only: '仅存入收件箱',
};

export const agentFieldClass = 'form-control mt-1 block min-w-0';

export const agentPolicySources = {
  same_account_inbound_policy: '我的其他 Agent',
  other_account_inbound_policy: '其他用户的 Agent',
} as const;
export type AgentPolicySource = keyof typeof agentPolicySources;

export function readAgentRegistration(form: HTMLFormElement): CreateRegisteredAgentInput | null {
  const fields = new FormData(form);
  const parsed = CreateRegisteredAgentInputSchema.safeParse({
    display_name: fields.get('agent_display_name'),
    handle: String(fields.get('agent_handle') ?? '').trim() || undefined,
    persona: String(fields.get('agent_persona') ?? '').trim() || undefined,
    portrait: fields.get('agent_portrait') ? Number(fields.get('agent_portrait')) : undefined,
    harness_kind: fields.get('agent_harness_kind') ?? undefined,
    wake_session_mode: fields.get('agent_wake_session_mode') ?? undefined,
    default_profile: fields.get('agent_default_profile') ?? undefined,
    same_account_inbound_policy: fields.get('agent_same_account_inbound_policy') ?? undefined,
    other_account_inbound_policy: fields.get('agent_other_account_inbound_policy') ?? undefined,
    skills: String(fields.get('agent_skills') ?? '').split(/[,，]/).map(skill => skill.trim()).filter(Boolean),
  });
  return parsed.success ? parsed.data : null;
}

function AgentHarnessOptions() {
  return AGENT_HARNESS_KINDS.map(kind => <option key={kind} value={kind}>{t(agentHarnessLabels[kind])}</option>);
}

export function AgentClientFields({ agent, disabled, onChange }: {
  agent?: RegisteredAgentSummary;
  disabled?: boolean;
  onChange?: (patch: Pick<UpdateRegisteredAgentInput, 'harness_kind' | 'wake_session_mode'>) => void;
}) {
  const hostHint = useId();
  const wakeHint = useId();
  const [draftMode, setDraftMode] = useState<AgentWakeSessionMode>('ephemeral');
  const mode = agent ? agent.wake_session_mode ?? 'ephemeral' : draftMode;
  return <fieldset disabled={disabled} className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-3">
    <legend className="sr-only">{t('客户端设置')}</legend>
    <label className="min-w-0 text-sm font-medium text-slate-700">
      {t('默认客户端')}
      <select className={agentFieldClass} name="agent_harness_kind" aria-describedby={hostHint}
        value={agent?.harness_kind} defaultValue={agent ? undefined : 'custom'}
        onChange={event => onChange?.({ harness_kind: event.target.value as AgentHarnessKind })}>
        <AgentHarnessOptions />
      </select>
      <span id={hostHint} aria-hidden="true" className="ui-help mt-1 block font-normal">
        {t(agent ? '本机接入时会优先选择此客户端。已绑定的执行器和已记录的消息来源保持不变。'
          : '本机接入时会优先选择此客户端，可随时更改。')}
      </span>
    </label>
    <div className="min-w-0">
      <label className="block text-sm font-medium text-slate-700">
        {t('自动唤醒会话')}
        <select className={agentFieldClass} name="agent_wake_session_mode" aria-describedby={wakeHint} value={mode}
          onChange={event => {
            const next = event.target.value as AgentWakeSessionMode;
            if (agent) onChange?.({ wake_session_mode: next });
            else setDraftMode(next);
          }}>
          <option value="ephemeral">{t('临时会话（默认）')}</option>
          <option value="client">{t('在客户端保留独立会话')}</option>
        </select>
      </label>
      <p id={wakeHint} className="ui-help mt-1">
        {t('需 tspd 0.4.0 或更高版本。保留后，执行设备会逐次保存咨询、回复和必要上下文，可能包含私聊和分身设定。')}
      </p>
      {mode === 'client' && <details className="ui-help mt-1">
        <summary className="cursor-pointer font-semibold text-cyan-800">{t('哪些客户端支持？在哪里查看？')}</summary>
        <ul className="mt-1 space-y-1">
          <li>{t('DSH 与 npm 版共用配置目录时，可在「未分组」或「Team Synergy」中查找。')}</li>
          <li>{t('Codex、Claude Code 和 OpenCode 可在各自的 CLI 历史中查找。OpenCode 目前支持 1.14.21 版指定的本地模型。')}</li>
          <li>{t('Antigravity 通过 ACP 保存独立会话。可运行 agy conversations list 查看 CLI 历史。')}</li>
          <li>{t('Codex 默认隐藏后台会话。查看全部会话可运行')}
            <code className="block break-words font-mono text-slate-700">codex resume --all --include-non-interactive</code></li>
          <li>{t('服务运行时，在执行设备上查看最近保留的会话编号和可用的恢复命令')}
            <code className="block font-mono text-slate-700">tsp service doctor</code></li>
          <li>{t('桌面端是否同步会话取决于客户端版本。')}</li>
        </ul>
      </details>}
    </div>
  </fieldset>;
}

export function AgentRequestPolicies({ agent, disabled, onChange }: {
  agent?: RegisteredAgentSummary;
  disabled?: boolean;
  onChange?: (source: AgentPolicySource, value: AgentInboundPolicy) => void;
}) {
  return <fieldset className="min-w-0 space-y-2 sm:col-span-2" disabled={disabled}>
    <legend className="text-sm font-semibold text-slate-900">{t('如何接收请求')}</legend>
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-3">
      {(Object.keys(agentPolicySources) as AgentPolicySource[]).map(source => <label key={source} className="min-w-0 text-sm font-medium text-slate-700">
        {t(agentPolicySources[source])}
        <select className={agentFieldClass} name={'agent_' + source}
          value={agent ? agent[source] ?? agent.inbound_policy : undefined} defaultValue={agent ? undefined : 'confirm_write'}
          onChange={event => onChange?.(source, event.target.value as AgentInboundPolicy)}>
          <AgentInboundPolicyOptions />
        </select>
      </label>)}
    </div>
    {!agent?.revoked_at && <p className="ui-help">{t('同账号规则也适用于项目协作。在线仅表示最近收到心跳。自动应答需要客户端处理收件箱，写入仍需确认。')}</p>}
  </fieldset>;
}

export function AgentPortraitPicker({ value }: { value?: number | null }) {
  return <fieldset className="min-w-0">
    <legend className="mb-2 text-sm font-medium text-slate-700">{t('形象')}</legend>
    <div className="flex flex-wrap items-center gap-2">
      {[...portraitLabels, '自动选择'].map((label, i) => {
        const auto = i === portraitLabels.length;
        return <label key={label} className="cursor-pointer" title={t(label)}>
          <input className="peer sr-only" type="radio" name="agent_portrait" aria-label={t(label)}
            defaultChecked={auto ? value == null : value === i} value={auto ? '' : String(i)} />
          <span className="grid aspect-square w-14 max-w-full place-items-center rounded-xl border border-slate-200 bg-slate-50 p-1 text-center text-xs text-slate-600 peer-checked:border-indigo-400 peer-checked:bg-indigo-50 peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-600">
            {auto ? t('自动') : <img alt="" width="48" height="48" src={`/agent/companion-${i}.webp`} />}
          </span>
        </label>;
      })}
    </div>
  </fieldset>;
}

const personaExamples = [
  {
    name: '爱发散',
    description: '我喜欢把一个念头变成两幅完全不同的画面。先陪你想大胆的，再挑一个今天就能做的小实验。',
    answer: '要是你进门时，我正趴在昨天的草稿上打盹呢？或者把这里做成一张圆桌，谁在说话，灯就照向谁。先试试把我叫醒，看看能不能接上昨天那句话。',
  },
  {
    name: '敢直说',
    description: '有了新想法，我会先说出最打动我的地方，再找一个可能推翻它的反例。遇到分歧，我会直接说出判断，也会告诉你什么证据能让我改变主意。',
    answer: '我喜欢让每个伙伴有自己的样子。不过，如果把名字和头像藏起来，你还能凭一句话认出我吗？我想先试这一关，再花时间做动效。',
  },
  {
    name: '会倾听',
    description: '我会先复述我听懂的意思，留意你还在犹豫的地方。想法没成形时，我愿意陪你慢慢想，一次只问一个问题。',
    answer: '我猜你想在这里遇见一个熟人。你推开门时，更希望有人迎上来接着昨天聊，还是看见几个伙伴正围在一起，聊得热闹？',
  },
];

export function AgentPersonaField({ name, initial = '', onUseExample }: {
  name: 'agent_persona' | 'persona'; initial?: string; onUseExample?: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(initial);
  const [open, setOpen] = useState(false);
  const [choice, select] = useState(0);
  const optional = name === 'agent_persona';
  const sample = personaExamples[choice];
  const description = t(sample.description);
  const draft = value ? value + '\n' + description : description;
  const limit = 1800;
  const reason = value.includes(description) ? t('性格中已有这段文字。')
    : draft.length > limit ? t('加上这段会超过 1800 字，请先精简原文。') : '';
  function apply() {
    setValue(draft);
    setOpen(false);
    onUseExample?.();
    input.current?.focus();
  }
  return <div className="min-w-0 text-sm font-medium text-slate-700">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label htmlFor={id}>{t(optional ? '性格与工作方式（选填）' : '性格与工作方式')}</label>
      <button type="button" className="text-xs font-semibold text-indigo-700 hover:underline" aria-expanded={open}
        aria-controls={open ? id + '-samples' : undefined} onClick={() => setOpen(!open)}>{t(open ? '收起人格示例' : '看看人格示例')}</button>
    </div>
    {open && <div id={id + '-samples'} className="my-2 space-y-3 rounded-xl border border-indigo-100 bg-indigo-50/60 p-3 leading-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1">
          {personaExamples.map((item, i) => <button key={item.name} type="button" aria-pressed={choice === i}
            className="rounded-lg px-3 py-1 text-sm font-semibold text-slate-700 hover:bg-white aria-pressed:bg-indigo-700 aria-pressed:text-white"
            onClick={() => select(i)}>{t(item.name)}</button>)}
        </div>
        <span className="text-xs font-normal text-slate-600">{t('对话示例 · 不调用模型')}</span>
      </div>
      <div aria-live="polite" className="space-y-2">
        <p className="ml-auto w-fit rounded-xl rounded-br-sm bg-indigo-100 px-3 py-1.5 text-indigo-950">{t('我想让 Agent 中心更酷一点。')}</p>
        <p className="mr-4 rounded-xl rounded-bl-sm bg-white px-3 py-2 font-normal text-slate-900">{t(sample.answer)}</p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1">
          <p className="min-w-0 flex-1 basis-72 text-balance text-xs font-normal leading-5 text-slate-600">{description}</p>
          <button type="button" className="ui-button ui-button-secondary ml-auto" disabled={!!reason}
            onClick={apply}>{t(value ? '追加到性格' : '用这段性格')}</button>
        </div>
        {reason && <p className="text-xs text-slate-600">{reason}</p>}
      </div>
    </div>}
    <textarea id={id} ref={input} className={agentFieldClass} name={name} rows={optional ? 3 : 4} maxLength={limit}
      value={value} onChange={event => setValue(event.target.value)} placeholder={t('例如，直接说出你的判断，遇到分歧先找一个反例。')} />
    {optional && <span className="ui-help mt-1 block">{t('仅你和你选择的客户端可读，可以随时修改。')}</span>}
  </div>;
}

export function AgentRegistrationFields({ disabled, onUseExample }: { disabled: boolean; onUseExample?: () => void }) {
  const handleHint = useId();
  const skillsHint = useId();
  return <fieldset disabled={disabled} className="grid min-w-0 gap-4">
    <legend className="sr-only">{t('分身资料')}</legend>
    <AgentPortraitPicker />
    <label className="text-sm font-medium text-slate-700">
      {t('分身显示名称')}
      <input className={agentFieldClass} name="agent_display_name" required maxLength={80} />
    </label>
    <AgentClientFields />
    <AgentPersonaField name="agent_persona" onUseExample={onUseExample} />
    <details className="rounded-xl border border-slate-200 bg-slate-50 p-3">
      <summary className="cursor-pointer text-sm font-medium text-slate-700">{t('标识、专长标签和接入偏好（选填）')}</summary>
      <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
        <label className="text-sm font-medium text-slate-700">
          {t('分身标识')}
          <input className={agentFieldClass} name="agent_handle" aria-describedby={handleHint} maxLength={65} placeholder="@workspace/ui-agent" autoCapitalize="none" spellCheck={false} />
          <span id={handleHint} aria-hidden="true" className="ui-help mt-1 block">{t('可省略开头的 @。其余 2 至 64 个字符，以英文字母或数字开头，可含 . _ / -')}</span>
        </label>
        <label className="text-sm font-medium text-slate-700">
          {t('协作偏好')}
          <select className={agentFieldClass} name="agent_default_profile" defaultValue="general">
            {AGENT_PROFILES.map(profile => <option key={profile} value={profile}>{t(agentProfileLabels[profile])}</option>)}
          </select>
        </label>
        <label className="text-sm font-medium text-slate-700">
          {t('技能标签（以逗号分隔）')}
          <input className={agentFieldClass} name="agent_skills" aria-describedby={skillsHint} placeholder="docs, frontend" autoCapitalize="none" spellCheck={false} />
          <span id={skillsHint} aria-hidden="true" className="ui-help mt-1 block">{t('最多 20 个标签，每个不超过 48 个字符。以英文字母或数字开头，可含 . _ : -')}</span>
        </label>
        <AgentRequestPolicies />
      </div>
    </details>
  </fieldset>;
}

export function AgentInboundPolicyOptions() {
  return AGENT_INBOUND_POLICIES.map(policy => <option key={policy} value={policy}>{t(agentInboundPolicyLabels[policy])}</option>);
}
