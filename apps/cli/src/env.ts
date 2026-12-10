/**
 * Canonical Team Synergy CLI environment variable resolution.
 * Standardizes on `TSP_*` prefixes while keeping legacy `ACP_*` and `AGENTCTL_HOME`
 * 100% backward-compatible.
 */

export type CredentialSource =
  | 'TSP_DEVICE_TOKEN'
  | 'TSP_TOKEN'
  | 'ACP_DEVICE_TOKEN'
  | 'ACP_TOKEN'
  | 'device_profile';

export function configuredApiUrl(): string {
  return process.env.TSP_API_URL?.trim() || process.env.ACP_API_URL?.trim() || '';
}

export function configuredPrincipalCode(): string {
  return process.env.TSP_PRINCIPAL_CODE?.trim() || process.env.ACP_PRINCIPAL_CODE?.trim() || '';
}

export function configuredDeviceToken(): string {
  return (
    process.env.TSP_DEVICE_TOKEN?.trim()
    || process.env.TSP_TOKEN?.trim()
    || process.env.ACP_DEVICE_TOKEN?.trim()
    || process.env.ACP_TOKEN?.trim()
    || ''
  );
}

export function configuredDeviceTokenSource(): CredentialSource {
  if (process.env.TSP_DEVICE_TOKEN?.trim()) return 'TSP_DEVICE_TOKEN';
  if (process.env.TSP_TOKEN?.trim()) return 'TSP_TOKEN';
  if (process.env.ACP_DEVICE_TOKEN?.trim()) return 'ACP_DEVICE_TOKEN';
  if (process.env.ACP_TOKEN?.trim()) return 'ACP_TOKEN';
  return 'device_profile';
}

export function configuredWorkspacesDir(): string {
  return process.env.TSP_WORKSPACES_DIR?.trim() || process.env.ACP_WORKSPACES_DIR?.trim() || '';
}

export function configuredRunLeaseToken(): string | undefined {
  return process.env.TSP_RUN_LEASE_TOKEN || process.env.ACP_RUN_LEASE_TOKEN || undefined;
}

export function configuredExecutionEpoch(): string | undefined {
  return process.env.TSP_EXECUTION_EPOCH || process.env.ACP_EXECUTION_EPOCH || undefined;
}

export function configuredHomeDir(): string {
  return process.env.TSP_HOME?.trim() || process.env.AGENTCTL_HOME?.trim() || '';
}

export function timingEnvEnabled(): boolean {
  const value = process.env.TSP_TIMING?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

const LEGACY_ENV_KEYS = [
  'ACP_API_URL',
  'ACP_PRINCIPAL_CODE',
  'ACP_DEVICE_TOKEN',
  'ACP_TOKEN',
  'ACP_WORKSPACES_DIR',
  'ACP_RUN_LEASE_TOKEN',
  'ACP_EXECUTION_EPOCH',
  'AGENTCTL_HOME',
] as const;

export function detectedLegacyEnvVars(): string[] {
  return LEGACY_ENV_KEYS.filter((key) => Boolean(process.env[key]?.trim()));
}
