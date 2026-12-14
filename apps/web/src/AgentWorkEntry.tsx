import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import type { WorkEventInput, WorkEventKind, WorkThread } from '../../../packages/contracts/src/agent-work';
import { recordAgentWork } from './agentNetworkApi';
import { agentFieldClass } from './AgentRegistrationFields';
import { t } from './i18n';
import { SkillError } from './SkillShared';
import { WorkspaceFormDialog } from './WorkspaceDialog';

export const eventLabels: Record<WorkEventKind, string> = {
  note: '笔记', progress: '进展', checkpoint: '阶段小结', decision: '决策', failure: '遇到问题', result: '成果',
  pause: '暂停', complete: '完成主题', reopen: '重新开启',
};

export function AgentWorkEntry({ agentCode, projectCode, thread, onClose, onRecorded }: {
  agentCode: string; projectCode?: string; thread?: WorkThread;
  onClose: () => void; onRecorded: (thread: WorkThread) => void;
}) {
  const [dirty, setDirty] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [kind, setKind] = useState<WorkEventKind>(thread?.status === 'done' ? 'reopen' : 'progress');
  const fromSnapshot = thread?.status === 'done' ? [] : thread?.checkpoint?.pending ?? [];
  const [threadKey] = useState(() => thread?.thread_key ?? crypto.randomUUID());
  // Retrying an unchanged draft after an interrupted response reuses the same event id.
  const [eventKey, setEventKey] = useState(() => crypto.randomUUID());
  const append = useMutation({
    mutationFn: (input: WorkEventInput) => recordAgentWork(agentCode, input),
    onSuccess: result => onRecorded(result.thread),
    gcTime: 0, retry: false,
  });
  function submit(event: FormEvent) {
    const fields = new FormData(event.currentTarget as HTMLFormElement);
    const value = (name: string) => String(fields.get(name) ?? '').trim();
    const lines = (name: string) => value(name).split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    const selected = new Set(fields.getAll('finish_pending'));
    const confirmed = fromSnapshot.filter((_, i) => selected.has(String(i)));
    const completed = [...new Set([...confirmed, ...lines('completed')])];
    const extras = { completed, pending: lines('pending'), artifacts: lines('artifacts') };
    const title = thread?.title ?? value('title');
    if (!title || !value('summary') || Object.values(extras).some(list => list.length > 12 || list.some(line => line.length > 320))) {
      setInvalid(true);
      return;
    }
    append.mutate({ ...extras, title, summary: value('summary'), next_step: value('next_step'), kind, host: 'web',
      project_code: projectCode, thread_key: threadKey, event_key: eventKey });
  }

  return <WorkspaceFormDialog size="wide" title={t(thread ? '记录进展' : '新建工作主题')} dirty={dirty}
    description={projectCode ? t('仅你可见。取回时会核对项目权限，请勿填写密钥或完整对话。')
      : t('这是个人经历。请勿在此记录项目私密资料、密钥或完整对话。')}
    onClose={onClose} onSubmit={submit} submitLabel={t('保存记录')} pending={append.isPending} submitDisabled={!dirty}>
    <div className="space-y-4 text-sm font-medium text-slate-700" onChange={() => {
      setDirty(true); setInvalid(false);
      if (append.isError) { append.reset(); setEventKey(crypto.randomUUID()); }
    }}>
      <div className="grid items-end gap-3 sm:grid-cols-[1fr_10rem]">
        {thread ? <h3 className="self-center break-words font-semibold">{thread.title}</h3> :
          <label>{t('工作主题')}<input className={agentFieldClass} name="title" maxLength={120} required /></label>}
        <label>{t('事件类型')}
          <select className={agentFieldClass} value={kind} onChange={e => setKind(e.target.value as WorkEventKind)}>
            {(Object.keys(eventLabels) as WorkEventKind[]).filter(key => (key === 'reopen') === (thread?.status === 'done'))
              .map(key => <option key={key} value={key}>{t(eventLabels[key])}</option>)}
          </select>
        </label>
      </div>
      <label className="block">{t('发生了什么？')}
        <textarea className={agentFieldClass} name="summary" rows={3} required maxLength={1200} />
      </label>
      {kind !== 'complete' && <label className="block">{t('下一步')}
        <input className={agentFieldClass} name="next_step" maxLength={500} />
      </label>}
      {fromSnapshot.length > 0 && <details className="rounded-xl bg-indigo-50/70 p-3" open={fromSnapshot.length <= 3}>
        <summary className="cursor-pointer text-indigo-950">{t('勾选已完成的待办')} · {fromSnapshot.length}</summary>
        <p className="ui-help mt-1">{t('从上次快照中选择。与手填的已完成事项合计最多 12 项，整理后更新。')}</p>
        <div className="mt-2 grid max-h-44 gap-1 overflow-y-auto">
          {fromSnapshot.map((item, i) => <label key={i} className="flex cursor-pointer items-start gap-2 rounded-lg p-1 hover:bg-white">
            <input type="checkbox" name="finish_pending" className="mt-0.5 size-4 shrink-0 accent-indigo-700" value={i} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{item}</span>
          </label>)}
        </div>
      </details>}
      <details className="rounded-xl bg-slate-50 p-3">
        <summary className="cursor-pointer">{t('补充进度与证据')}</summary>
        <p className="ui-help mt-1">{t('每组最多 12 行，每行不超过 320 字。将待办原文填入已完成，整理时会自动划掉。')}</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label>{t('已完成')}<textarea className={agentFieldClass} name="completed" rows={2} /></label>
          {kind !== 'complete' && <label>{t('待办事项')}<textarea className={agentFieldClass} name="pending" rows={2} /></label>}
          <label className="sm:col-span-2">{t('文件、版本或测试引用')}<textarea className={agentFieldClass} name="artifacts" rows={2} /></label>
        </div>
      </details>
      {invalid && <p role="alert" className="text-rose-700">{t('请补全主题和摘要，并检查进度与证据的长度。')}</p>}
      <SkillError error={append.error} />
    </div>
  </WorkspaceFormDialog>;
}
