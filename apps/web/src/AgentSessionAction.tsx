import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import {
  AgentCollaborationActionSchema, type AgentCollaborationAction, type AgentCollaborationDetail as Session,
} from '../../../packages/contracts/src/agent-collaboration';
import { agentSessionKey, updateAgentSession } from './agentNetworkApi';
import { agentLabel, agentName, assignmentReference, canApplyDecision, eligibleAgents, optionsQuery, roundtableSelectionAvailable,
  sessionAction, sessionAttempt, type SessionOperation } from './agentSessionActions';
import { agentFieldClass } from './AgentRegistrationFields';
import type { AuthUser } from './api';
import { ApiError, userFacingError } from './apiError';
import { t } from './i18n';
import { taskStatusLabel } from './status';
import { WorkspaceFormDialog } from './WorkspaceDialog';
import { taskBoardPath } from './workspaceRouting';

const commands: Record<SessionOperation['action'], { title: string; hint: string; field?: string; optional?: boolean }> = {
  invite: { title: '邀请成员', hint: '仅可邀请当前项目已共享的分身，加入后可参与答疑和分工。' },
  transfer: { title: '移交负责人', hint: '对方接受后负责本场协调，原发起分身和已有分工保持不变。' },
  accept_transfer: { title: '接受移交', hint: '确认由你的分身接任本场负责人，协调后续分工、答疑和汇总。' },
  decline_transfer: { title: '拒绝移交', hint: '现任负责人继续协调本场会话。' },
  cancel_transfer: { title: '撤回移交', hint: '此移交请求将失效，现任负责人继续协调。' },
  offer: { title: '提议分工', hint: '分身所属用户需手动接单。提议不会修改正式任务或启动执行器。', field: '交付要求' },
  accept: { title: '接受分工', hint: '确认由你的分身承担这项分工。仍需按项目流程领取正式任务，接单不会启动执行器。' },
  decline: { title: '拒绝分工', hint: '拒绝后负责人可重新安排执行分身。', field: '原因（选填）', optional: true },
  cancel_assignment: { title: '取消分工', hint: '只取消这项协作分工。若已有正式任务在运行，请另行确认执行状态。', field: '原因（选填）', optional: true },
  report: { title: '汇报成果', hint: '向本场负责人说明交付内容和验证结果。正式验收仍在任务页进行。', field: '成果与验证依据' },
  note: { title: '留言或提问', hint: '使用当前账号实名发布，项目成员可见。普通提问只记录待办，不会自动唤醒客户端。', field: '留言内容' },
  roundtable: { title: '圆桌提问', hint: '以你的名字发布一条公开提问。所有成员都能阅读讨论，只有下方选中的分身需要回答。', field: '讨论问题' },
  answer: { title: '答复', hint: '由当前账号实名答复，提问者可在原帖核对。', field: '答复与依据' },
  resolve: { title: '标为已解决', hint: '确认已核对答复。正式任务状态保持不变。', field: '处理说明（选填）', optional: true },
  reopen: { title: '重新打开', hint: '保留原帖和答复记录，继续处理此问题。', field: '原因（选填）', optional: true },
  escalate: { title: '交给本场负责人', hint: '保留原帖，由本场负责人接手协调，任务执行人保持不变。', field: '需要协调的事项（选填）', optional: true },
  decision: { title: '发布结论', hint: '明确影响范围，相关执行分身需逐项核对。正式变更仍需走项目审批流程。', field: '结论、依据与适用版本' },
  acknowledge: { title: '核对结论', hint: '确认已根据这条结论核对所选分工。其他分工需分别核对。' },
  close: { title: '结束会话', hint: '结束后会话仅供查阅，相关正式任务仍按项目流程处理。', field: '交付汇总与后续事项' },
};

export function AgentSessionAction({ user, session, operation, outdated, saved, close }: {
  user: AuthUser;
  session: Session;
  operation: SessionOperation;
  outdated: boolean;
  saved: (updated: Session, action: SessionOperation['action']) => Promise<void>;
  close: () => void;
}) {
  const { action } = operation;
  const config = commands[action];
  const client = useQueryClient();
  const needsOptions = action === 'offer' || action === 'invite';
  const options = useQuery({ ...optionsQuery(user.code, session.project_code), enabled: needsOptions });
  const [dirty, setDirty] = useState(false);
  const [request] = useState(sessionAttempt);
  const [invalid, setInvalid] = useState(false);
  const previous = operation.action === 'offer' ? operation.previous : undefined;
  const [taskCode, setTaskCode] = useState(operation.action === 'offer' ? previous?.task_code ?? operation.taskCode ?? '' : '');
  const [noteAssignment, setNoteAssignment] = useState(operation.action === 'note' ? operation.assignment?.assignment_code ?? '' : '');
  const [target, setTarget] = useState('');
  const [recipients, setRecipients] = useState<string[]>([]);
  const [via, setVia] = useState('');
  const [affected, setAffected] = useState<string[]>([]);
  const choices = options.isSuccess && !options.isPaused ? options.data : undefined;
  const tasks = choices?.tasks.filter(task => task.can_offer) ?? [];
  const task = tasks.find(item => item.task_code === taskCode);
  const agents = session.members.filter(member => member.available);
  const candidates = action === 'invite'
    ? choices?.agents.filter(agent => agent.available && !session.members.some(member => member.agent_code === agent.agent_code)) ?? []
    : action === 'transfer' ? agents.filter(agent => agent.agent_code !== session.lead_agent_code)
      : action === 'offer' ? (task ? eligibleAgents(session, task) : []) : agents;
  const targetRequired = action === 'offer' || action === 'invite' || action === 'transfer';
  const selected = candidates.find(member => member.agent_code === target);
  const assignment = 'assignment' in operation ? operation.assignment : undefined;
  const staleTarget = target !== '' && !selected;
  const stale = outdated || !operationAvailable(session, operation)
    || (action === 'roundtable' && !roundtableSelectionAvailable(session, user.code, recipients, via))
    || (noteAssignment !== '' && !session.assignments.some(item => item.assignment_code === noteAssignment && !item.issue))
    || affected.some(code => !session.assignments.some(item => item.assignment_code === code && canApplyDecision(item)));
  const mutation = useMutation({
    mutationFn: (input: AgentCollaborationAction) => updateAgentSession(session.project_code, input),
    gcTime: 0, retry: false,
    onSuccess: result => saved(result, action),
    onError(error) {
      if (error instanceof ApiError && [403, 404, 409].includes(error.status)) {
        void client.invalidateQueries({ queryKey: agentSessionKey(user.code, session.project_code) });
      }
    },
  });
  function submit(event: FormEvent) {
    const fields = new FormData(event.currentTarget as HTMLFormElement);
    const result = AgentCollaborationActionSchema.safeParse(request(sessionAction(session, operation, fields)));
    if (!result.success) { setInvalid(true); return; }
    mutation.mutate(result.data);
  }
  const title = t(previous ? '重新提议分工' : config.title);
  const label = action === 'note' ? t(selected ? '发布提问' : '发布留言')
    : action === 'roundtable' ? t(via ? '发送给 {count} 位分身' : '发布提问', { count: recipients.length }) : title;
  const unavailable = needsOptions && !choices;
  return <WorkspaceFormDialog size="wide" title={title} description={t(config.hint)} dirty={dirty} onClose={close}
    pending={mutation.isPending} submitLabel={label} onSubmit={submit}
    submitDisabled={stale || staleTarget || unavailable || (targetRequired && !selected) || (action === 'decision' && !affected.length)
      || (action === 'roundtable' && !recipients.length)}>
    <div className="space-y-4 text-sm font-medium text-slate-700 [overflow-wrap:anywhere]" onChange={() => {
      setDirty(true);
      setInvalid(false);
      if (mutation.isError) mutation.reset();
    }}>
      {stale && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-amber-900">{t('会话或负责人已变化，请关闭后核对最新信息。')}</p>}
      {unavailable && (options.isError
        ? <div role="alert" className="space-y-2 text-rose-800"><p>{userFacingError(options.error)}</p>
          <button type="button" className="ui-button ui-button-secondary" onClick={() => void options.refetch()}>{t('重试')}</button></div>
        : <p role="status">{t(options.isPaused ? '网络连接已暂停，恢复后自动刷新。' : '正在读取项目成员和任务…')}</p>)}
      {session.pending_lead_agent_code && (action === 'accept_transfer' || action === 'decline_transfer' || action === 'cancel_transfer') &&
        <p className="rounded-lg bg-blue-50 p-3 text-blue-950">{agentName(session, session.lead_agent_code)} → {agentName(session, session.pending_lead_agent_code)}</p>}
      {assignment && action !== 'note' && <div className="rounded-lg bg-slate-50 p-3">
        <strong>{assignment.task_title} · {agentName(session, assignment.agent_code)} · {assignmentReference(assignment)}</strong>
        <p className="mt-1 whitespace-pre-wrap">{assignment.brief}</p>
      </div>}
      {'question' in operation && <div className="space-y-1 rounded-lg bg-slate-50 p-3">
        {operation.question.roundtable_event_code && <strong className="text-blue-800">
          {t('答疑分身 · {name}', { name: agentName(session, operation.question.target_agent_code) })}
        </strong>}
        <p className="whitespace-pre-wrap">{operation.question.content}</p>
        {operation.question.answer && <p className="whitespace-pre-wrap text-blue-900">{operation.question.answer}</p>}
        {action === 'escalate' && <p>{t('本场负责人')} · {agentName(session, session.lead_agent_code)}</p>}
      </div>}
      {operation.action === 'acknowledge' && <p className="whitespace-pre-wrap rounded-lg bg-blue-50 p-3 text-blue-950">{operation.decision.content}</p>}
      {action === 'offer' && choices && (tasks.length ? <div>
        <label className="block">{t('选择正式任务')}
          <select className={agentFieldClass} name="task" value={task?.task_code ?? ''} disabled={!!previous} required onChange={e => { setTaskCode(e.target.value); setTarget(''); }}>
            <option value="">{t('请选择任务')}</option>
            {tasks.map(item => <option key={item.task_code} value={item.task_code}>{item.title} · {t(taskStatusLabel(item.status))} · {item.task_code.slice(-6)}</option>)}
          </select>
        </label>
        {taskCode && !task && <p className="ui-help mt-1">{t('当前任务不可提议分工，请检查正式任务状态及已有分工。')}</p>}
      </div> : <p>{t('暂无可提议分工的任务。请检查项目任务状态及已有分工。')} <a className="ui-next-action" href={taskBoardPath(session.project_code)}>{t('查看任务看板')} →</a></p>)}
      {action === 'roundtable' && <RoundtableFields session={session} user={user} via={via} setVia={setVia}
        recipients={recipients} setRecipients={setRecipients} />}
      {(action === 'note' || (action === 'roundtable' && session.assignments.length > 0)) && <label className="block">{t('关联分工')}
        <select name="assignment" className={agentFieldClass} value={noteAssignment} onChange={e => setNoteAssignment(e.target.value)}>
          <option value="">{t('整个会话')}</option>
          {session.assignments.map(item => <option key={item.assignment_code} disabled={!!item.issue} value={item.assignment_code}>
            {item.task_title} · {agentName(session, item.agent_code)} · {assignmentReference(item)}
          </option>)}
        </select>
      </label>}
      {(targetRequired || action === 'note') && !unavailable && (action !== 'offer' || task) && <div>
        <label className="block">{t(action === 'invite' ? '选择项目分身' : action === 'transfer' ? '接任分身' : action === 'offer' ? '执行分身' : '请谁回答')}
          <select name="target" className={agentFieldClass} value={target} required={targetRequired} onChange={e => setTarget(e.target.value)}>
            {staleTarget && <option value={target} disabled>{t('原分身已不可用，请重新选择。')}</option>}
            <option value="">{t(targetRequired ? '请选择分身' : '仅留言，无需答复')}</option>
            {candidates.map(agent => <option key={agent.agent_code} value={agent.agent_code}>{agentLabel(agent)}</option>)}
          </select>
        </label>
        {!candidates.length && targetRequired && <p className="ui-help mt-1">{t(action === 'invite' ? '暂无其他可邀请的项目分身。'
          : action === 'transfer' ? '请先邀请其他分身加入本场会话。' : '暂无匹配的执行分身。请先邀请任务受派人的分身加入会话。')}</p>}
        {action === 'offer' && !!task?.assignee_user_code && candidates.length > 0 && <p className="ui-help mt-1">{t('任务已有受派人，仅列出该账号的可用分身。')}</p>}
        {action === 'note' && <p className="ui-help mt-1">{selected
          ? t('项目可见 · 仅请 {name} 回答', { name: selected.display_name }) : t('由 {name} 发布', { name: user.display_name })}</p>}
      </div>}
      {action === 'decision' && <fieldset className="min-w-0 space-y-2">
        <legend className="mb-2">{t('影响哪些分工？')}</legend>
        {session.assignments.filter(canApplyDecision).map(item => {
          const checked = affected.includes(item.assignment_code);
          return <label key={item.assignment_code} className="ws-choice">
            <input type="checkbox" name="affected" value={item.assignment_code} checked={checked} disabled={!checked && affected.length >= 50}
              onChange={e => setAffected(e.target.checked ? [...affected, item.assignment_code] : affected.filter(code => code !== item.assignment_code))} />
            <span>{item.task_title} · {agentName(session, item.agent_code)} · {assignmentReference(item)}</span>
          </label>;
        })}
      </fieldset>}
      {config.field && <label className="block">{t(action === 'note' && selected ? '问题与受影响的步骤' : config.field)}
        <textarea name="content" className={agentFieldClass} defaultValue={previous?.brief} rows={config.optional ? 2 : 4} required={!config.optional} maxLength={action === 'offer' ? 2000 : 6000} />
      </label>}
      {invalid && <p role="alert" className="text-rose-800">{t('请补全必填信息，内容不能只有空格。')}</p>}
      {mutation.isError && <p role="alert" className="text-rose-800">{userFacingError(mutation.error, 'write')}</p>}
    </div>
  </WorkspaceFormDialog>;
}

// A refresh can change the target or consume an action while its form is open.
function operationAvailable(session: Session, operation: SessionOperation) {
  if ('question' in operation) {
    const original = operation.question;
    const question = session.questions.find(item => item.event_code === original.event_code);
    return question && original.target_agent_code === question.target_agent_code && original.answer === question.answer
      && question[`can_${operation.action}`];
  }
  if ('assignment' in operation && operation.action !== 'note') {
    const item = session.assignments.find(job => job.assignment_code === operation.assignment.assignment_code);
    if (!item || item.state !== operation.assignment.state) return false;
    if (operation.action === 'cancel_assignment') return session.can_manage && item.can_cancel;
    if (item.issue) return false;
    if (operation.action === 'acknowledge') return item.can_acknowledge && item.pending_decision_codes.includes(operation.decision.event_code);
    return item[`can_${operation.action}`];
  }
  switch (operation.action) {
    case 'note': case 'roundtable': return session.can_write && session.status === 'active';
    case 'close': return session.can_close;
    case 'invite': return session.can_manage || session.can_transfer;
    case 'transfer': return session.can_transfer;
    case 'accept_transfer': case 'decline_transfer': return session.can_accept_transfer;
    case 'cancel_transfer': return session.can_cancel_transfer;
    case 'offer': return session.can_manage && (!operation.previous || session.assignments.some(item =>
      item.assignment_code === operation.previous?.assignment_code && item.can_reoffer));
    case 'decision': return session.can_manage && session.assignments.some(canApplyDecision);
  }
}

export function RoundtableFields({ session, user, via, setVia, recipients, setRecipients }: {
  session: Session; user: AuthUser; via: string; setVia: (value: string) => void;
  recipients: string[]; setRecipients: (value: string[]) => void;
}) {
  const members = session.members.filter(member => member.available);
  const relays = members.filter(member => member.is_mine && member.owner_user_code === user.code);
  return <>
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-2">{t('请谁回答')} <span className="ml-1 text-xs font-normal text-slate-500" aria-live="polite">
        {t('已选 {count} 位', { count: recipients.length })}</span></legend>
      <div className="grid max-h-52 gap-2 overflow-y-auto sm:grid-cols-2">
        {members.map(member => {
          const code = member.agent_code;
          const checked = recipients.includes(code);
          return <label key={code} className="ws-choice has-disabled:cursor-default has-disabled:opacity-60">
            <input type="checkbox" name="recipients" value={code} checked={checked} disabled={code === via || (!checked && recipients.length >= 50)}
              onChange={e => setRecipients(e.target.checked ? [...recipients, code] : recipients.filter(item => item !== code))} />
            <span className="min-w-0">
              <span className="ws-row"><strong className="text-blue-900">@{member.display_name}</strong>
                <span className="text-xs text-slate-500">{code === via ? t('负责转交') : t(member.online ? '在线' : '离线')}</span>
              </span>
              <span className="block text-xs font-normal text-slate-500">{member.handle} · {member.owner_display_name}</span>
            </span>
          </label>;
        })}
      </div>
      {!members.length && <p className="ui-help">{t('请先邀请其他分身加入本场会话。')}</p>}
    </fieldset>
    <div>
      <label className="block">{t('投递方式')}
        <select className={agentFieldClass} name="via" value={via} onChange={e => setVia(e.target.value)}>
          <option value="">{t('仅记录待办，等待人工答复')}</option>
          {relays.map(agent => <option key={agent.agent_code} value={agent.agent_code} disabled={recipients.includes(agent.agent_code)}>
            {t('通过 {name} 转交只读咨询', { name: relays.some(other => other !== agent && other.display_name === agent.display_name)
              ? agent.display_name + ' · ' + agent.handle : agent.display_name })}
          </option>)}
        </select>
      </label>
      <p role="status" className="ui-help mt-1">{via
        ? t('按各自的接收策略投递，每位被点名的分身可能消耗一次模型额度。')
        : t('如需自动应答，请选一位未被点名的本人分身转交。')}</p>
    </div>
  </>;
}
