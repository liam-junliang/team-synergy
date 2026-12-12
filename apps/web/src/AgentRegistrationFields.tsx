import {
  AGENT_HARNESS_KINDS, AGENT_INBOUND_POLICIES, AGENT_PROFILES, CreateRegisteredAgentInputSchema,
  type AgentHarnessKind, type AgentInboundPolicy, type AgentProfile, type CreateRegisteredAgentInput,
} from '../../../packages/contracts/src/agent-network';
import { t } from './i18n';

export const agentHarnessLabels: Record<AgentHarnessKind, string> = {
  claudecode: 'Claude Code',
  codex: 'Codex',
  dsh: 'DSH',
  opencode: 'OpenCode',
  remote_a2a: '远程 A2A',
  custom: '自定义宿主',
};

export const agentProfileLabels: Record<AgentProfile, string> = {
  planner: '规划拆解',
  builder: '研发实现',
  verifier: '独立审查',
};

export const agentInboundPolicyLabels: Record<AgentInboundPolicy, string> = {
  auto_readonly: '自动应答只读咨询',
  confirm_write: '写入或耗时委派需确认',
  inbox_only: '仅接收离线留言',
};

export const agentFieldClass = 'mt-1 block w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-cyan-600 disabled:bg-slate-100 disabled:text-slate-500';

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

export function AgentRegistrationFields({ disabled }: { disabled: boolean }) {
  return <fieldset disabled={disabled} className="grid min-w-0 gap-3 sm:grid-cols-2">
    <legend className="mb-2 text-sm font-semibold text-slate-900">{t('分身资料')}</legend>
    <label className="text-sm font-medium text-slate-700">
      {t('分身显示名称')}
      <input className={agentFieldClass} name="agent_display_name" required maxLength={80} />
    </label>
    <label className="text-sm font-medium text-slate-700">
      {t('分身句柄')}
      <input className={agentFieldClass} name="agent_handle" required maxLength={65} placeholder="@workspace/ui-agent" autoCapitalize="none" spellCheck={false} />
    </label>
    <label className="text-sm font-medium text-slate-700">
      {t('宿主驱动')}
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
      {t('防打扰接单策略')}
      <select className={agentFieldClass} name="agent_inbound_policy" defaultValue="confirm_write">
        <AgentInboundPolicyOptions />
      </select>
    </label>
    <label className="text-sm font-medium text-slate-700">
      {t('技能标签（以逗号分隔）')}
      <input className={agentFieldClass} name="agent_skills" placeholder="docs, frontend" autoCapitalize="none" spellCheck={false} />
    </label>
  </fieldset>;
}

export function AgentInboundPolicyOptions() {
  return AGENT_INBOUND_POLICIES.map(policy => <option key={policy} value={policy}>{t(agentInboundPolicyLabels[policy])}</option>);
}
