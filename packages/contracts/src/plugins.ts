/** Diagram Design ships its own, independently verified set of targets. */
export const diagramDesignHosts = ['codex', 'dsh', 'claudecode'] as const;
export const pluginHosts = [...diagramDesignHosts, 'antigravity'] as const;
export const pluginScopes = ['platform', 'personal', 'project'] as const;
export const pluginKinds = ['hosted', 'virtual'] as const;
export const pluginActions = ['submit', 'publish', 'reject', 'withdraw'] as const;

export type PluginHost = typeof pluginHosts[number];
export type PluginScope = typeof pluginScopes[number];
export type PluginKind = typeof pluginKinds[number];
export type PluginAction = typeof pluginActions[number];
export type PluginVersionStatus = 'draft' | 'pending' | 'rejected' | 'published' | 'withdrawn';

export interface PluginTargetInput {
  host: PluginHost;
  source_url?: string;
  installation_instructions?: string;
  host_version?: string;
  verified?: boolean;
}

export interface PluginReleaseInput {
  name: string;
  version: string;
  description?: string;
  source_url?: string;
  source_commit?: string;
  license?: string;
  change_summary?: string;
  targets: PluginTargetInput[];
}

export interface PluginCreateInput {
  scope_type: PluginScope;
  project_code?: string;
  kind: PluginKind;
  release?: PluginReleaseInput;
  source?: { plugin_code: string; revision: number };
}

export interface PluginTarget {
  host: PluginHost;
  source_url: string | null;
  installation_instructions: string;
  host_version: string | null;
  verified: boolean;
  filename: string | null;
  sha256: string | null;
  size_bytes: number | null;
}

export interface PluginVersion {
  revision: number;
  base_revision: number | null;
  status: PluginVersionStatus;
  name: string;
  version: string;
  description: string;
  source_url: string | null;
  source_commit: string | null;
  license: string | null;
  change_summary: string;
  review_reason: string | null;
  submitted_by_name?: string | null;
  reviewed_by_name?: string | null;
  source_plugin_code: string | null;
  source_revision: number | null;
  created_at: string;
  published_at: string | null;
  can_edit: boolean;
  targets: PluginTarget[];
}

export interface PluginCatalogItem {
  code: string;
  scope_type: PluginScope;
  project_code: string | null;
  kind: PluginKind | null;
  skill_code: string | null;
  current_revision: number | null;
  selected_revision: number | null;
  archived: boolean;
  saved: boolean;
  saved_revision: number | null;
  can_edit: boolean;
  can_review: boolean;
  can_archive: boolean;
  release: PluginVersion | null;
}

export interface PluginDetail extends PluginCatalogItem {
  versions: PluginVersion[];
}

export interface PluginList {
  items: PluginCatalogItem[];
  can_create: boolean;
  next_cursor: string | null;
}

export interface PluginRevisionReference {
  code: string;
  revision: number;
}

export const maxPluginArtifactBytes = 25 * 1024 * 1024;
