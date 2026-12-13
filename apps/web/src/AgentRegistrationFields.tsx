import {
  AGENT_HARNESS_KINDS, AGENT_INBOUND_POLICIES, AGENT_PROFILES, CreateRegisteredAgentInputSchema,
  type AgentHarnessKind, type AgentInboundPolicy, type AgentProfile, type CreateRegisteredAgentInput,
} from '../../../packages/contracts/src/agent-network';
import { useId } from 'react';
import { t } from './i18n';

export const agentHarnessLabels: Record<AgentHarnessKind, string> = {
  claudecode: 'Claude Code',
  codex: 'Codex',
  dsh: 'DSH',
  opencode: 'OpenCode',
  remote_a2a: '远程 A2A',
  custom: '其他客户端',
};

export const agentProfileLabels: Record<AgentProfile, string> = {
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

export function readAgentRegistration(form: HTMLFormElement): CreateRegisteredAgentInput | null {
  const fields = new FormData(form);
  const parsed = CreateRegisteredAgentInputSchema.safeParse({
    display_name: fields.get('agent_display_name'),
    handle: fields.get('agent_handle'),
    harness_kind: fields.get('agent_harness_kind'),
    default_profile: fields.get('agent_default_profile'),
    inbound_policy: fields.get('agent_inbound_policy'),
    skills: String(fields.get('agent_skills') ?? '').split(/[,，]/).map(skill => skill.trim()).filter(Boolean),
  });
  return parsed.success ? parsed.data : null;
}

export function AgentPolicyHint() {
  return <p className="ui-help">{t('自动应答需要保持 Agent 客户端运行并启用收件箱处理。写入仍需确认。')}</p>;
}

export function AgentRegistrationFields({ disabled }: { disabled: boolean }) {
  const handleHint = useId();
  const skillsHint = useId();
  return <fieldset disabled={disabled} className="grid min-w-0 gap-3 sm:grid-cols-2">
    <legend className="mb-2 text-sm font-semibold text-slate-900">{t('分身资料')}</legend>
    <label className="text-sm font-medium text-slate-700">
      {t('分身显示名称')}
      <input className={agentFieldClass} name="agent_display_name" required maxLength={80} />
    </label>
    <label className="text-sm font-medium text-slate-700">
      {t('分身标识')}
      <input className={agentFieldClass} name="agent_handle" aria-describedby={handleHint} required maxLength={65} placeholder="@workspace/ui-agent" autoCapitalize="none" spellCheck={false} />
      <span id={handleHint} aria-hidden="true" className="ui-help mt-1 block">{t('可省略开头的 @。其余 2 至 64 个字符，以英文字母或数字开头，可含 . _ / -')}</span>
    </label>
    <label className="text-sm font-medium text-slate-700">
      {t('Agent 客户端')}
      <select className={agentFieldClass} name="agent_harness_kind" defaultValue="custom">
        {AGENT_HARNESS_KINDS.map(kind => <option key={kind} value={kind}>{t(agentHarnessLabels[kind])}</option>)}
      </select>
    </label>
    <label className="text-sm font-medium text-slate-700">
      {t('默认职责')}
      <select className={agentFieldClass} name="agent_default_profile" defaultValue="builder">
        {AGENT_PROFILES.map(profile => <option key={profile} value={profile}>{t(agentProfileLabels[profile])}</option>)}
      </select>
    </label>
    <label className="text-sm font-medium text-slate-700">
      {t('如何接收请求')}
      <select className={agentFieldClass} name="agent_inbound_policy" defaultValue="confirm_write">
        <AgentInboundPolicyOptions />
      </select>
    </label>
    <label className="text-sm font-medium text-slate-700">
      {t('技能标签（以逗号分隔）')}
      <input className={agentFieldClass} name="agent_skills" aria-describedby={skillsHint} placeholder="docs, frontend" autoCapitalize="none" spellCheck={false} />
      <span id={skillsHint} aria-hidden="true" className="ui-help mt-1 block">{t('最多 20 个标签，每个不超过 48 个字符。以英文字母或数字开头，可含 . _ : -')}</span>
    </label>
    <div className="sm:col-span-2"><AgentPolicyHint /></div>
  </fieldset>;
}

export function AgentInboundPolicyOptions() {
  return AGENT_INBOUND_POLICIES.map(policy => <option key={policy} value={policy}>{t(agentInboundPolicyLabels[policy])}</option>);
}
