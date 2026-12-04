import { useMutation } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { t } from './i18n';
import {
  createPlugin, pluginHostLabels, pluginHosts, revisePlugin,
  type PluginDetail, type PluginHost, type PluginKind, type PluginReleaseInput,
  type PluginRevisionReference, type PluginScope, type PluginTargetInput, type PluginVersion,
} from './pluginsApi';
import { SkillError } from './SkillShared';
import { WorkspaceDialog } from './WorkspaceDialog';

interface Props {
  scope: PluginScope;
  projectCode?: string;
  existing?: { detail: PluginDetail; base: PluginVersion };
  onClose: () => void;
  onSaved: (result: PluginRevisionReference) => void;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block text-sm font-semibold text-slate-700">
    <span className="mb-1 block">{label}</span>
    {children}
  </label>;
}

export function PluginEditorDialog({ scope, projectCode, existing, onClose, onSaved }: Props) {
  const base = existing?.base;
  const [kind, setKind] = useState<PluginKind>(existing?.detail.kind ?? 'hosted');
  const [release, setRelease] = useState({
    name: base?.name ?? '',
    version: '',
    description: base?.description ?? '',
    source_url: base?.source_url ?? '',
    source_commit: base?.source_commit ?? '',
    license: base?.license ?? '',
    change_summary: '',
  });
  const [targets, setTargets] = useState<Partial<Record<PluginHost, PluginTargetInput>>>(() =>
    Object.fromEntries((base?.targets ?? []).map(item => [item.host, {
      host: item.host,
      source_url: item.source_url ?? undefined,
      installation_instructions: item.installation_instructions,
      host_version: item.host_version ?? undefined,
      verified: false,
    }])));
  const enabledTargets = pluginHosts.flatMap(host => targets[host] ? [targets[host]] : []);
  const field = (key: keyof typeof release, value: string) => setRelease(current => ({ ...current, [key]: value }));
  const updateTarget = (host: PluginHost, patch: Partial<PluginTargetInput>) =>
    setTargets(current => ({ ...current, [host]: { ...current[host], ...patch, host } }));

  const save = useMutation({
    mutationFn: () => {
      const input: PluginReleaseInput = {
        name: release.name.trim(),
        version: release.version.trim(),
        description: release.description.trim(),
        source_url: release.source_url.trim() || undefined,
        source_commit: release.source_commit.trim() || undefined,
        license: release.license.trim() || undefined,
        change_summary: release.change_summary.trim(),
        targets: enabledTargets.map(target => ({
          host: target.host,
          source_url: kind === 'virtual' ? target.source_url?.trim() || undefined : undefined,
          installation_instructions: target.installation_instructions?.trim() || undefined,
          host_version: target.host_version?.trim() || undefined,
          verified: scope === 'platform' ? target.verified || undefined : undefined,
        })),
      };
      return existing
        ? revisePlugin(existing.detail.code, input)
        : createPlugin({ scope_type: scope, project_code: projectCode, kind, release: input });
    },
    onSuccess: onSaved,
  });
  const title = t(existing ? '新建插件版本' : '创建插件');
  const enoughTargets = kind === 'hosted' ? enabledTargets.length > 0
    : Boolean(release.source_url.trim() || enabledTargets.some(item => item.source_url?.trim()));

  return <WorkspaceDialog id="plugin-editor" size="wide" title={title}
    description={t(kind === 'hosted' ? '保存草稿后，可为所选宿主上传各自的安装包。' : '填写插件来源或各宿主的安装链接。')}
    dismissDisabled={save.isPending} onClose={onClose}
    footer={<div className="flex justify-end gap-2">
      <button className="ui-button ui-button-secondary" type="button" disabled={save.isPending} onClick={onClose}>{t('取消')}</button>
      <button className="ui-button ui-button-primary" type="submit" form="plugin-editor-form"
        disabled={save.isPending || !release.name.trim() || !release.version.trim() || !enoughTargets}>{t(save.isPending ? '保存中…' : '保存草稿版本')}</button>
    </div>}>
    <form id="plugin-editor-form" className="space-y-4" onSubmit={event => { event.preventDefault(); save.mutate(); }}>
      {!existing && <Field label={t('交付方式')}>
        <select className="form-control w-full" value={kind}
          onChange={event => setKind(event.target.value === 'virtual' ? 'virtual' : 'hosted')}>
          <option value="hosted">{t('实体安装包')}</option>
          <option value="virtual">{t('虚拟插件（外链）')}</option>
        </select>
      </Field>}
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_11rem]">
        <Field label={t('插件名称')}><input required maxLength={120} className="form-control w-full"
          value={release.name} onChange={event => field('name', event.target.value)} /></Field>
        <Field label={t('显示版本')}><input required maxLength={100} placeholder="1.0.0" className="form-control w-full"
          value={release.version} onChange={event => field('version', event.target.value)} /></Field>
      </div>
      <Field label={t('描述')}><textarea maxLength={2500} rows={2} className="form-control w-full"
        value={release.description} onChange={event => field('description', event.target.value)} /></Field>
      <Field label={t('来源链接')}><input type="url" maxLength={2048} className="form-control w-full"
        value={release.source_url} onChange={event => field('source_url', event.target.value)} /></Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('来源提交号')}><input maxLength={64} pattern="[a-fA-F0-9]{7,64}" className="form-control w-full font-mono"
          value={release.source_commit} onChange={event => field('source_commit', event.target.value)} /></Field>
        <Field label={t('许可证')}><input maxLength={120} className="form-control w-full"
          value={release.license} onChange={event => field('license', event.target.value)} /></Field>
      </div>
      {existing && <Field label={t('版本变更说明')}><textarea maxLength={1000} rows={2} className="form-control w-full"
        value={release.change_summary} onChange={event => field('change_summary', event.target.value)} /></Field>}
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-semibold text-slate-700">{t('支持的宿主')}</legend>
        {pluginHosts.map(host => {
          const target = targets[host];
          return <div key={host} className="rounded-lg border border-slate-200 p-3">
            <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
              <input type="checkbox" checked={Boolean(target)} onChange={event =>
                event.target.checked ? updateTarget(host, {}) : setTargets(current => ({ ...current, [host]: undefined }))} />
              {pluginHostLabels[host]}
            </label>
            {target && <div className="mt-3 grid gap-3">
              {kind === 'virtual' && <Field label={t('安装链接')}><input type="url" maxLength={2048} className="form-control w-full"
                value={target.source_url ?? ''} onChange={event => updateTarget(host, { source_url: event.target.value })} /></Field>}
              <Field label={t('宿主版本')}><input required={target.verified} maxLength={100} className="form-control w-full"
                value={target.host_version ?? ''} onChange={event => updateTarget(host, { host_version: event.target.value })} /></Field>
              {scope === 'platform' && <label className="flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={Boolean(target.verified)} onChange={event => updateTarget(host, { verified: event.target.checked })} />
                {t('已在所填宿主版本验证')}
              </label>}
              <Field label={t('安装说明')}><textarea rows={2} maxLength={4000} className="form-control w-full"
                value={target.installation_instructions ?? ''} onChange={event => updateTarget(host, { installation_instructions: event.target.value })} /></Field>
            </div>}
          </div>;
        })}
      </fieldset>
      <SkillError error={save.error} />
    </form>
  </WorkspaceDialog>;
}
