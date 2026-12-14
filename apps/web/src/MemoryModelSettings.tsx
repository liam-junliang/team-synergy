import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  adminMemoryModelKey, getAdminMemoryModel, listAdminMemoryModels, saveAdminMemoryModel, testAdminMemoryModel,
  type AdminMemoryModel,
} from './adminApi';
import { ApiError } from './apiError';
import { t } from './i18n';

type Write = 'save' | 'reset';
type Action = Write | 'list' | 'test';
const card = 'min-w-0 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm';

export function MemoryModelSettings({ accountCode }: { accountCode: string }) {
  const client = useQueryClient();
  const [saved, setSaved] = useState<Write | null>(null);
  const queryKey = adminMemoryModelKey(accountCode);
  const config = useQuery({
    queryKey, queryFn: ({ signal }) => getAdminMemoryModel(signal), enabled: !!accountCode,
    gcTime: 0, staleTime: Infinity, retry: false,
  });
  if (!accountCode) return null;
  if (!config.isSuccess || config.isFetching || config.isPaused) return <section className={card}>
    <h2 className="text-base font-bold text-slate-900">{t('记忆模型')}</h2>
    {config.isError && !config.isFetching ? <div className="mt-3 flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm text-rose-700">{t('无法加载记忆模型配置，请检查管理员权限或稍后重试。')}</p>
      <button type="button" className="ui-button ui-button-secondary" onClick={() => void config.refetch()}>{t('重新加载配置')}</button>
    </div> : <p role="status" className="ui-help mt-2">{t(config.isPaused ? '已离线，恢复连接后请重试。' : '正在加载配置…')}</p>}
  </section>;

  return <MemoryModelForm key={accountCode + ':' + config.data.revision} current={config.data}
    saved={saved} onEdit={() => setSaved(null)} onReload={() => void config.refetch()}
    onSaved={(result, action) => {
      client.setQueryData(queryKey, result);
      void client.invalidateQueries({ queryKey: ['memory-center'] });
      setSaved(action);
    }} />;
}

function failureMessage(error: unknown, action: Action) {
  if (error instanceof ApiError) {
    if (error.code === 'settings_forbidden') return '只有系统管理员可以配置记忆模型。';
    if (error.code === 'settings_input_invalid' || error.code === 'request_body_too_large') return '请检查网关地址、模型 ID 和密钥格式。远端网关需要 HTTPS。';
  }
  if (action === 'list') return '无法查询模型。请检查地址和密钥，或手动输入模型 ID。';
  if (action === 'test') return '测试失败。请检查网关、密钥、模型 ID 和 JSON 模式。';
  return '未能更新记忆模型，请重新加载配置后再试。';
}

type FormProps = {
  current: AdminMemoryModel;
  saved: Write | null;
  onEdit: () => void;
  onReload: () => void;
  onSaved: (model: AdminMemoryModel, action: Write) => void;
};

export function MemoryModelForm({ current, saved, onEdit, onReload, onSaved }: FormProps) {
  // The legacy local provider uses a different protocol. Never prefill its URL as a compatible API.
  const legacy = current.provider === 'ollama';
  const [url, setUrl] = useState(legacy ? '' : current.base_url);
  const [model, setModel] = useState(legacy ? '' : current.model);
  const [jsonMode, setJsonMode] = useState(current.json_mode);
  const [models, setModels] = useState<string[]>([]);
  const [typed, setTyped] = useState(false);
  const [remove, setRemove] = useState(false);
  const [confirm, setConfirm] = useState<Write | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState('');
  const [tested, setTested] = useState(false);
  const password = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const address = url.trim();
  const sameAddress = !!address && address === current.base_url;
  const canKeep = sameAddress && current.has_key;
  const ready = !!address && !!model.trim();
  const changed = current.source === 'environment' || !sameAddress || model.trim() !== current.model || jsonMode !== current.json_mode || typed || remove;
  const disabled = !!pending || conflict;
  function edit() {
    onEdit();
    setError('');
    setTested(false);
  }
  function clearKey() {
    if (password.current) password.current.value = '';
    setTyped(false);
    setRemove(false);
    setModels([]);
  }
  async function run(action: Action) {
    if (active.current || conflict) return;
    const task = new AbortController();
    active.current = task;
    setPending(action);
    setConfirm(null);
    edit();
    try {
      // Read the secret only for this request. Keep it out of React state and mutation caches.
      const key = password.current?.value;
      const draft = {
        base_revision: current.revision, base_url: address, json_mode: jsonMode,
        api_key: key || (canKeep && !remove ? undefined : null),
      };
      if (action === 'list') {
        setModels([]);
        const result = await listAdminMemoryModels(draft, task.signal);
        if (task.signal.aborted) return;
        setModels(result.models);
        if (!result.models.length) setError('网关没有返回可选模型，请手动输入模型 ID。');
      } else if (action === 'test') {
        const result = await testAdminMemoryModel({ ...draft, model: model.trim() }, task.signal);
        if (!task.signal.aborted) setTested(result.ok);
      } else {
        const result = await saveAdminMemoryModel(action === 'reset'
          ? { reset: true, base_revision: current.revision } : { ...draft, model: model.trim() }, task.signal);
        if (task.signal.aborted) return;
        clearKey();
        setUrl(result.provider === 'ollama' ? '' : result.base_url);
        setModel(result.provider === 'ollama' ? '' : result.model);
        setJsonMode(result.json_mode);
        onSaved(result, action);
      }
    } catch (cause) {
      if (task.signal.aborted) return;
      if (cause instanceof ApiError && cause.code === 'settings_revision_conflict') {
        clearKey();
        setConflict(true);
      } else setError(failureMessage(cause, action));
    } finally {
      active.current = null;
      if (!task.signal.aborted) setPending(null);
    }
  }

  const success = saved === 'reset' ? '已恢复部署环境中的记忆模型配置。' : saved === 'save' ? '记忆模型配置已保存。'
    : tested ? '连接成功，模型已返回有效的 JSON。' : '';
  return <form className={card} autoComplete="off" aria-busy={!!pending} onSubmit={event => {
    event.preventDefault();
    if (ready && changed && !disabled && !confirm) setConfirm('save');
  }}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold text-slate-900">{t('记忆模型')}</h2>
        <span className={'rounded-full px-2.5 py-1 text-xs font-medium ' + (current.enabled ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800')}>
          {t(current.enabled ? '记忆已启用' : '记忆已暂停')}
        </span>
      </div>
      <p className="ui-help min-w-0 break-all">{t(current.source === 'admin' ? '管理员配置' : '部署环境配置')} · {legacy && 'Ollama · '}
        <span className="font-mono text-slate-700">{current.model || t('尚未选择模型')}</span>
      </p>
    </header>
    <p className="mt-2 text-sm leading-6 text-slate-500">{t('使用兼容 OpenAI 的网关提取记忆、整理工作摘要。网关会收到用户授权的内容。')}</p>
    {!current.enabled && <p className="mt-1 text-xs leading-5 text-amber-800">{t('可先保存和测试。启用记忆需在服务端设置 TSP_MEMORY_ENABLED=1。')}</p>}

    <fieldset disabled={disabled || !!confirm} className="mt-5 min-w-0">
      <div className="grid min-w-0 gap-x-5 gap-y-4 lg:grid-cols-2">
        <div className="min-w-0">
          <label className="ui-field-label">{t('网关地址')}
            <input type="url" className="form-control mt-2" required maxLength={2048} spellCheck={false} autoCapitalize="none"
              placeholder="https://gateway.example.com/v1" value={url} onChange={event => {
                setUrl(event.target.value);
                clearKey();
                setModel('');
                edit();
              }} />
          </label>
          <p className="ui-help mt-1.5">{t('填写 API 基础地址。远端使用 HTTPS，本机回环地址可用 HTTP。')}</p>
        </div>
        <div className="min-w-0">
          <label className="ui-field-label">{t('API 密钥')}
            <input ref={password} type="password" autoComplete="new-password" spellCheck={false} maxLength={4096}
              className="form-control mt-2" placeholder={t(canKeep && !remove ? '已配置，留空沿用原密钥' : '无需密钥时可留空')}
              onChange={event => { setTyped(!!event.target.value); setRemove(false); setModels([]); edit(); }} />
          </label>
          <div className="ui-help mt-1.5 flex flex-wrap items-center gap-x-3">
            <span>{t(remove ? '保存后将移除原密钥。' : '更改地址会清空输入，不会沿用其他地址的密钥。')}</span>
            {(typed || canKeep) && <button type="button" className="font-medium text-cyan-700 hover:underline"
              onClick={() => { clearKey(); if (!typed) setRemove(!remove); edit(); }}>
              {t(typed ? '清空输入' : remove ? '撤销移除' : '移除密钥')}
            </button>}
          </div>
        </div>
        <div className="min-w-0">
          <label htmlFor="memory-model-id" className="ui-field-label">{t('模型 ID')}</label>
          <div className="mt-2 flex items-center gap-2">
            <input id="memory-model-id" type="text" required maxLength={160} value={model} spellCheck={false} autoCapitalize="none"
              className="form-control min-w-0 flex-1" placeholder={t('手动输入或查询模型')} onChange={event => { setModel(event.target.value); edit(); }} />
            <button type="button" className="ui-button ui-button-secondary ui-button-roomy" disabled={!address} onClick={() => void run('list')}>
              {t(pending === 'list' ? '查询中…' : '查询模型')}
            </button>
          </div>
          {!!models.length && <select aria-label={t('选择模型')} className="form-control mt-2" value={models.includes(model) ? model : ''}
            onChange={event => { setModel(event.target.value); edit(); }}>
            <option value="" disabled>{t('从 {count} 个模型中选择', { count: models.length })}</option>
            {models.map(id => <option value={id} key={id}>{id}</option>)}
          </select>}
        </div>
        <div className="min-w-0 self-center">
          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium text-slate-800">
            <input type="checkbox" className="size-4 accent-cyan-600" checked={jsonMode} onChange={event => { setJsonMode(event.target.checked); edit(); }} />
            {t('JSON 模式')}
          </label>
          <p className="ui-help mt-1.5">{t('网关不支持 response_format 时可关闭。模型仍需返回有效的 JSON。')}</p>
        </div>
      </div>
    </fieldset>
    {conflict && <div className="mt-4 flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm text-amber-800">{t('另一位管理员已更新配置。请重新加载并核对后再保存。')}</p>
      <button type="button" className="ui-button ui-button-secondary" onClick={onReload}>{t('重新加载配置')}</button>
    </div>}
    {error && !confirm && <p role="alert" className="mt-4 text-sm text-rose-700">{t(error)}</p>}
    {success && !confirm && <p role="status" className="mt-4 text-sm text-emerald-700">{t(success)}</p>}
    <footer className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
      {confirm ? <>
        <p role="alert" className="min-w-0 basis-72 text-sm leading-6 text-slate-700 sm:flex-1">{t(confirm === 'reset'
          ? '恢复部署环境配置将删除管理员保存的网关和密钥，确认恢复吗？'
          : '保存后，全平台的新记忆请求将使用此网关和模型。确认保存吗？')}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="ui-button ui-button-secondary" onClick={() => setConfirm(null)}>{t('取消')}</button>
          <button type="button" className="ui-button ui-button-primary" onClick={() => void run(confirm)}>{t(confirm === 'reset' ? '确认恢复' : '确认保存')}</button>
        </div>
      </> : <>
        <p className="ui-help">{t('测试仅发送固定样例，可能产生少量模型费用。')}</p>
        <div className="flex flex-wrap gap-2">
          {current.source === 'admin' && <button type="button" className="ui-button ui-button-secondary" disabled={disabled}
            onClick={() => setConfirm('reset')}>{t(pending === 'reset' ? '恢复中…' : '恢复环境配置')}</button>}
          <button type="button" className="ui-button ui-button-secondary" disabled={disabled || !ready}
            onClick={() => void run('test')}>{t(pending === 'test' ? '测试中…' : '测试连接')}</button>
          <button type="submit" className="ui-button ui-button-primary" disabled={disabled || !ready || !changed}>
            {t(pending === 'save' ? '保存中…' : '保存模型配置')}
          </button>
        </div>
      </>}
    </footer>
  </form>;
}
