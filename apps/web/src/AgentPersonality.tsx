import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { CreateRegisteredAgentInputSchema, UpdateRegisteredAgentInputSchema, type AgentIdentityRevision, type AgentRuntime } from '../../../packages/contracts/src/agent-network';
import { createRegisteredAgent, updateRegisteredAgent } from './agentNetworkApi';
import { agentFieldClass, AgentPersonaField, AgentPortraitPicker } from './AgentRegistrationFields';
import { ApiError } from './apiError';
import { t } from './i18n';
import { SkillError } from './SkillShared';
import { WorkspaceFormDialog } from './WorkspaceDialog';

export type IdentityDraft = { lesson?: string; version?: AgentIdentityRevision | AgentRuntime; fork?: boolean };

export function AgentPersonality({ identity, onClose, refresh, lesson, version, fork, onFork }: IdentityDraft & {
  identity: AgentRuntime; onClose: () => void; refresh: () => Promise<void>; onFork: (code: string) => void;
}) {
  // Keep the original revision with the draft even when the background query updates.
  const [base] = useState(identity);
  const draft = version ?? base;
  const [dirty, setDirty] = useState(Boolean(lesson || version));
  const [invalid, setInvalid] = useState(false);
  const save = useMutation({
    mutationFn: (patch: ReturnType<typeof UpdateRegisteredAgentInputSchema.parse>) => {
      const { display_name, portrait, persona, agreements, skills } = patch;
      return fork ? createRegisteredAgent(CreateRegisteredAgentInputSchema.parse({ display_name, portrait, persona, agreements, skills }))
        : updateRegisteredAgent(base.agent_code, patch);
    },
    gcTime: 0, retry: false, onSuccess: refresh,
  });
  const conflict = save.error instanceof ApiError && save.error.code === 'agent_revision_conflict';
  function submit(event: FormEvent) {
    const fields = new FormData(event.currentTarget as HTMLFormElement);
    const split = (name: string, separator: RegExp) => String(fields.get(name) ?? '').split(separator).map(v => v.trim()).filter(Boolean);
    const result = UpdateRegisteredAgentInputSchema.safeParse({
      base_revision: base.revision, display_name: fields.get('name'), persona: fields.get('persona'),
      portrait: fields.get('agent_portrait') ? Number(fields.get('agent_portrait')) : null,
      agreements: split('agreements', /\r?\n/), skills: split('skills', /[,，]/), sleep_model_enabled: fields.has('use_model'),
    });
    setInvalid(!result.success);
    if (result.success) save.mutate(result.data, { onSuccess: agent => { onClose(); if (fork) onFork(agent.agent_code); } });
  }
  return <WorkspaceFormDialog id="agent-personality" size="wide" title={t(fork ? '创建新伙伴' : version ? '恢复到历史版本' : '人格与默契')}
    description={t(fork ? '仅复制形象、性格、约定和技能标签。连接、项目、经历、已装备技能和模型授权均不继承。'
      : '名字和技能标签会显示在共享名片上。性格和约定只提供给你和你选择的客户端。')}
    dirty={dirty} onClose={onClose} onSubmit={submit} pending={save.isPending} submitDisabled={!dirty || conflict}
    leading={<span className="text-xs text-slate-500">{base.handle} · v{draft.revision}</span>} submitLabel={t(fork ? '创建新伙伴' : '保存设定')}>
    <div className="grid min-w-0 gap-4 text-sm font-medium text-slate-700" onChange={() => { setDirty(true); setInvalid(false); }}>
      <AgentPortraitPicker value={draft.portrait} />
      <label>{t('分身显示名称')}
        <input className={agentFieldClass} name="name" required maxLength={80} defaultValue={fork ? '' : draft.display_name} />
      </label>
      <AgentPersonaField name="persona" initial={draft.persona} onUseExample={() => setDirty(true)} />
      <label>{t('我们的约定')}
        <textarea className={agentFieldClass} name="agreements" rows={3}
          defaultValue={[...draft.agreements, ...(lesson ? [lesson] : [])].join('\n')} placeholder={t('例如，讨论方案时，先告诉我你最推荐哪一个。')} />
        <span className="ui-help mt-1 block">{t('每行一条，最多 12 条，每条不超过 240 字。')}</span>
      </label>
      <label>{t('技能标签（以逗号分隔）')}
        <input className={agentFieldClass} name="skills" autoCapitalize="none" spellCheck={false} defaultValue={draft.skills.join(', ')} />
        <span className="ui-help mt-1 block">{t('标签帮助匹配技能，不会授予工具或项目权限。')}</span>
      </label>
      {!fork && <label className="flex items-start gap-3 rounded-xl border border-indigo-100 bg-indigo-50/60 p-3">
        <input className="mt-0.5 size-4 shrink-0 accent-indigo-700" type="checkbox" name="use_model" defaultChecked={base.sleep_model_enabled} />
        <span>{t('允许睡眠时使用平台模型')}
          <span className="mt-1 block text-xs font-normal leading-5 text-slate-600">{t('默认用规则整理。开启后，平台会把这个 Agent 的工作摘要片段发送给管理员配置的模型，可能产生费用。模型未启用或不可用时仍用规则。')}</span>
        </span>
      </label>}
      {invalid && <p className="text-rose-700" role="alert">{t('请检查名字、约定长度和技能标签格式。') + ' ' + t('最多 20 个标签，每个不超过 48 个字符。以英文字母或数字开头，可含 . _ : -')}</p>}
      {conflict ? <p className="text-rose-700" role="alert">{t('这份设定已在别处更新。请保留需要的文字，关闭并重新打开后再编辑。')}</p>
        : <SkillError error={save.error} />}
    </div>
  </WorkspaceFormDialog>;
}
