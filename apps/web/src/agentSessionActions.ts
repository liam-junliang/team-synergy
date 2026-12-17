import type {
  AgentCollaborationAction, AgentCollaborationAssignment, AgentCollaborationDetail, AgentCollaborationEvent,
  AgentCollaborationMember, AgentCollaborationQuestion, AgentCollaborationSummary, AgentCollaborationTaskOption,
} from '../../../packages/contracts/src/agent-collaboration';
import { agentSessionKey, getAgentSessionOptions } from './agentNetworkApi';
import { t } from './i18n';

export type SessionOperation =
  | { action: 'invite' | 'transfer' | 'accept_transfer' | 'decline_transfer' | 'cancel_transfer' | 'decision' | 'close' | 'roundtable' }
  | { action: 'offer'; taskCode?: string; previous?: AgentCollaborationAssignment }
  | { action: 'accept' | 'decline' | 'cancel_assignment' | 'report'; assignment: AgentCollaborationAssignment }
  | { action: 'note'; assignment?: AgentCollaborationAssignment }
  | { action: 'answer' | 'resolve' | 'reopen' | 'escalate'; question: AgentCollaborationQuestion }
  | { action: 'acknowledge'; assignment: AgentCollaborationAssignment; decision: AgentCollaborationEvent };

export function optionsQuery(userCode: string, project: string) {
  return {
    queryKey: [...agentSessionKey(userCode, project), 'options'],
    queryFn: ({ signal }: { signal: AbortSignal }) => getAgentSessionOptions(project, signal),
    gcTime: 0, retry: false, refetchOnWindowFocus: 'always' as const,
  };
}

export function availableMember(session: AgentCollaborationSummary, code: string) {
  return session.members.find(item => item.agent_code === code && item.available);
}

export function roundtableSelectionAvailable(session: AgentCollaborationSummary, userCode: string, recipients: string[], via: string) {
  const relay = via && availableMember(session, via);
  return (!via || (!!relay && relay.is_mine && relay.owner_user_code === userCode))
    && recipients.every(code => code !== via && !!availableMember(session, code));
}

export function agentName(session: AgentCollaborationSummary, code: string) {
  return availableMember(session, code)?.display_name ?? t('已不可用 · 尾号 {code}', { code: code.slice(-4) });
}

export function agentLabel(agent: AgentCollaborationMember) {
  if (!agent.available) return t('已不可用 · 尾号 {code}', { code: agent.agent_code.slice(-4) });
  return [agent.display_name, agent.handle, agent.owner_display_name].filter(Boolean).join(' · ');
}

export function openAssignment(item: AgentCollaborationAssignment) {
  return item.state === 'offered' || item.state === 'accepted';
}

export function canApplyDecision(item: AgentCollaborationAssignment) {
  return openAssignment(item) && !item.issue;
}

const assignmentStates: Record<AgentCollaborationAssignment['state'], string> = {
  offered: '待接单', accepted: '已接单', declined: '已拒绝', reported: '已汇报', cancelled: '已取消',
};

export function assignmentStatus(item: AgentCollaborationAssignment) {
  return t(item.issue ? '待撤回' : assignmentStates[item.state]);
}

export function assignmentReference(item: AgentCollaborationAssignment) {
  return assignmentStatus(item) + ' · #' + item.assignment_code.slice(-6);
}

export function eligibleAgents(session: AgentCollaborationDetail, task: AgentCollaborationTaskOption) {
  return session.members.filter(member => member.available && task.can_offer
    && (!task.assignee_user_code || member.owner_user_code === task.assignee_user_code));
}

// Retries of the same form reuse its key, even after a lost response. Each new form starts fresh.
export function sessionAttempt() {
  const keys = new Map<string, string>();
  return <T extends object>(input: T) => {
    const payload = JSON.stringify(input);
    let key = keys.get(payload);
    if (!key) {
      key = crypto.randomUUID();
      keys.set(payload, key);
    }
    return { ...input, idempotency_key: key };
  };
}

type ActionPayload<T = AgentCollaborationAction> = T extends AgentCollaborationAction ? Omit<T, 'idempotency_key'> : never;

export function sessionAction(session: AgentCollaborationDetail, op: SessionOperation, fields: FormData): ActionPayload {
  const value = (key: string) => String(fields.get(key) ?? '').trim();
  const command = { collaboration_code: session.collaboration_code, lead_revision: session.lead_revision };
  const content = value('content');
  const target_agent_code = value('target');
  const { action } = op;
  switch (action) {
    case 'invite': case 'transfer': return { ...command, action, target_agent_code };
    case 'offer': return { ...command, action, task_code: op.previous?.task_code ?? value('task'), target_agent_code, brief: content };
    case 'accept': return { ...command, action, assignment_code: op.assignment.assignment_code };
    case 'report': return { ...command, action, assignment_code: op.assignment.assignment_code, content };
    case 'decline': case 'cancel_assignment':
      return { ...command, action, assignment_code: op.assignment.assignment_code, ...(content && { content }) };
    case 'note': {
      const assignment = value('assignment') ? { assignment_code: value('assignment') } : {};
      return target_agent_code
        ? { ...command, ...assignment, action: 'question', target_agent_code, content }
        : { ...command, ...assignment, action, content };
    }
    case 'roundtable': {
      const via = value('via');
      const assignment = value('assignment');
      return { ...command, action, content, target_agent_codes: [...new Set(fields.getAll('recipients').map(String))],
        ...(via && { via_agent_code: via }), ...(assignment && { assignment_code: assignment }) };
    }
    case 'answer': return { ...command, action, event_code: op.question.event_code, content };
    case 'resolve': case 'reopen': case 'escalate':
      return { ...command, action, event_code: op.question.event_code, ...(content && { content }) };
    case 'decision': return { ...command, action, content, assignment_codes: fields.getAll('affected').map(String) };
    case 'acknowledge': return { ...command, action, assignment_code: op.assignment.assignment_code, event_code: op.decision.event_code };
    case 'close': return { ...command, action, content };
    case 'accept_transfer': case 'decline_transfer': case 'cancel_transfer': return { ...command, action };
  }
}
