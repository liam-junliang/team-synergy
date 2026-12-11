import {
  maxPluginArtifactBytes,
  pluginHosts,
  type PluginAction,
  type PluginCreateInput,
  type PluginDetail,
  type PluginHost,
  type PluginList,
  type PluginReleaseInput,
  type PluginRevisionReference,
  type PluginScope,
} from '../../../packages/contracts/src/plugins';
import { fetchEnvelope } from './api';
import { t } from './i18n';

export { pluginHosts };
export type * from '../../../packages/contracts/src/plugins';

export const pluginHostLabels: Record<PluginHost, string> = { codex: 'Codex', dsh: 'DSH', claudecode: 'Claude Code' };

interface CollabPluginBundle {
  manifest: {
    plugin: 'team-synergy-collab';
    version: string;
    artifacts: {
      host: PluginHost; filename: string; sha256: string; size_bytes: number; installation_instructions: string;
    }[];
  };
  downloads: Record<PluginHost, string>;
}

export function getCollabPluginBundle(signal?: AbortSignal) {
  return fetchEnvelope<CollabPluginBundle>('/plugins/platform/team-synergy-collab', { signal });
}

function pluginPath(code: string) {
  return '/plugins/' + encodeURIComponent(code);
}

function revisionPath(code: string, revision: number) {
  return pluginPath(code) + '/versions/' + revision;
}

function targetPath(code: string, revision: number, host: PluginHost) {
  return revisionPath(code, revision) + '/targets/' + host;
}

export async function listPlugins(scope: PluginScope, projectCode?: string, host?: PluginHost, search = '', signal?: AbortSignal, management = false, cursor?: string) {
  const params = new URLSearchParams({ scope });
  if (projectCode) params.set('project_code', projectCode);
  if (host) params.set('host', host);
  if (management) params.set('management', '1');
  if (cursor) params.set('cursor', cursor);
  if (search.trim()) params.set('q', search.trim());
  return fetchEnvelope<PluginList>('/plugins?' + params, { signal });
}

export function getPlugin(code: string, signal?: AbortSignal, personal = false) {
  return fetchEnvelope<PluginDetail>(pluginPath(code) + (personal ? '?view=personal' : ''), { signal });
}

export function createPlugin(input: PluginCreateInput) {
  return fetchEnvelope<PluginRevisionReference>('/plugins', { method: 'POST', body: JSON.stringify(input) });
}

export function revisePlugin(code: string, release: PluginReleaseInput) {
  return fetchEnvelope<PluginRevisionReference>(pluginPath(code) + '/versions', {
    method: 'POST',
    body: JSON.stringify(release),
  });
}

export function actOnPlugin(code: string, revision: number, action: PluginAction, reason?: string) {
  return fetchEnvelope(revisionPath(code, revision) + '/actions', { method: 'POST', body: JSON.stringify({ action, reason }) });
}

export function archivePlugin(code: string) {
  return fetchEnvelope(pluginPath(code) + '/archive', { method: 'POST' });
}

export function savePlugin(code: string, revision: number) {
  return fetchEnvelope(pluginPath(code) + '/save', { method: 'PUT', body: JSON.stringify({ revision }) });
}

export function unsavePlugin(code: string) {
  return fetchEnvelope(pluginPath(code) + '/save', { method: 'DELETE' });
}

export function importDiagramDesignPlugin() {
  return fetchEnvelope<PluginRevisionReference>('/plugins/platform/diagram-design/import', { method: 'POST' });
}

export function pluginDownloadHref(code: string, revision: number, host: PluginHost) {
  return '/api' + targetPath(code, revision, host) + '/download';
}

export function acceptedPluginExtension(host: PluginHost) {
  return host === 'dsh' ? '.tgz' : '.zip';
}

export async function uploadPluginFile(code: string, revision: number, host: PluginHost, packageFile: File) {
  const extension = acceptedPluginExtension(host);
  if (!packageFile.name.toLowerCase().endsWith(extension)) {
    throw new Error(t('请为该宿主选择 {extension} 文件。', { extension }));
  }
  if (!packageFile.size || packageFile.size > maxPluginArtifactBytes) {
    throw new Error(t('安装包必须非空且不超过 25 MiB。'));
  }
  const safeName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(packageFile.name)
    ? packageFile.name.slice(0, -extension.length) + extension
    : 'plugin-' + host + extension;
  return fetchEnvelope(targetPath(code, revision, host) + '/upload', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Plugin-Filename': safeName },
    body: packageFile,
  });
}

export function safePluginExternalUrl(value: string | null | undefined) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.toString();
  } catch {
    // Invalid and relative addresses cannot be opened as plugin sources.
  }
  return undefined;
}
