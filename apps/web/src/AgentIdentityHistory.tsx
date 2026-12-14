import { useMutation, useQuery } from '@tanstack/react-query';
import type { AgentRuntime } from '../../../packages/contracts/src/agent-network';
import type { IdentityDraft } from './AgentPersonality';
import { agentFleetKey, clearIdentityHistory, readIdentityHistory } from './agentNetworkApi';
import { formatDateTime, t } from './i18n';
import { SkillError } from './SkillShared';

export function AgentIdentityHistory({ owner, identity, edit, refresh }: {
  owner: string; identity: AgentRuntime; edit: (draft: IdentityDraft) => void; refresh: () => Promise<void>;
}) {
  const code = identity.agent_code;
  const history = useQuery({
    queryKey: [...agentFleetKey(owner), 'history', code],
    queryFn: ({ signal }) => readIdentityHistory(code, signal),
    retry: false, gcTime: 0, refetchInterval: 30_000,
  });
  const erase = useMutation({
    mutationFn: () => clearIdentityHistory(code), gcTime: 0, retry: false, onSuccess: refresh,
  });
  const revisions = history.isSuccess && !history.isPaused ? history.data.revisions : [];
  return <section className="ui-surface space-y-4 p-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 className="ui-section-title">{t('人格成长史')}</h3>
        <p className="ui-help mt-1">{t('保留最近 20 个旧版本。恢复时可以先编辑，权限和已装备技能保持不变。')}</p>
      </div>
      <button type="button" className="ui-button ui-button-secondary"
        onClick={() => edit({ version: identity, fork: true })}>{t('从当前版本创建伙伴')}</button>
    </header>
    {history.isPending && <p role="status" className="ui-help">{t('正在读取人格…')}</p>}
    {history.isError && <button type="button" className="ui-button ui-button-secondary" onClick={() => void history.refetch()}>{t('重试')}</button>}
    <SkillError error={erase.error ?? history.error} />
    <ol className="work-events text-sm text-slate-700 [overflow-wrap:anywhere]">
      {[identity, ...revisions].map(item => {
        const older = 'archived_at' in item;
        return <li key={item.revision}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <strong className="text-slate-900">{item.display_name} · v{item.revision}</strong>
            <span className="text-xs text-slate-500">{older ? formatDateTime(item.archived_at) : t('当前版本')}</span>
          </div>
          <p className="mt-2 whitespace-pre-line">{item.persona || t('未设置性格')}</p>
          {item.agreements.length > 0 && <ul className="mt-2 list-disc pl-5 text-slate-600">{item.agreements.map((value, i) => <li key={i}>{value}</li>)}</ul>}
          {item.skills.length > 0 && <p className="mt-1 text-xs text-slate-500">{item.skills.join(' · ')}</p>}
          {older && <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className="ui-button ui-button-secondary" disabled={erase.isPending}
              onClick={() => edit({ version: item })}>{t('恢复此版本')}</button>
            <button type="button" className="ui-button ui-button-secondary" disabled={erase.isPending}
              onClick={() => edit({ version: item, fork: true })}>{t('从此版本创建伙伴')}</button>
          </div>}
        </li>;
      })}
    </ol>
    {!!revisions.length && <button type="button" className="text-sm text-rose-700 hover:underline" disabled={erase.isPending}
      onClick={() => { if (window.confirm(t('确定清空所有旧版本？保留当前设定，此操作无法撤销。'))) erase.mutate(); }}>
      {t('清空旧版本')}
    </button>}
  </section>;
}
