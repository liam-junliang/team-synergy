import type { CreateRegisteredAgentInput, RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';
import { fetchEnvelope } from './api';

export type McpRefreshFailureReason = 'idle_expired' | 'authorization_expired' | 'authorization_revoked' | 'access_lost' | 'scope_changed' | 'refresh_token_reused';

export interface McpConnection {
  code: string;
  name: string;
  projectCode: string | null;
  allowPersonalMemory: boolean;
  allowPersonalExperienceWrite?: boolean;
  allowProjectExperienceWrite?: boolean;
  allowPersonalPlugins?: boolean;
  allowTaskWrite: boolean;
  allowWorkspaceWrite?: boolean;
  credentialType?: 'oauth' | 'manual';
  canRefresh?: boolean;
  accessExpiresAt?: string | null;
  expiresAt: string;
  absoluteExpiresAt?: string | null;
  lastRefreshedAt?: string | null;
  lastRefreshFailedAt?: string | null;
  lastRefreshFailureReason?: McpRefreshFailureReason | null;
  toolsetRevision?: string;
  revokedAt: string | null;
}

export interface CreateMcpConnectionInput {
  name: string;
  allowPersonalMemory: boolean;
  allowPersonalExperienceWrite?: boolean;
  allowProjectExperienceWrite?: boolean;
  allowPersonalPlugins?: boolean;
  allowTaskWrite: boolean;
  allowWorkspaceWrite?: boolean;
}

export interface NewMcpConnection {
  connection: McpConnection;
  token: string;
}

export interface McpAuthorizationRequest {
  clientName: string;
  redirectOrigin: string;
  requestedTaskWrite: boolean;
  requestedWorkspaceWrite?: boolean;
  requestedPersonalMemory: boolean;
  requestedPersonalExperienceWrite?: boolean;
  requestedProjectExperienceWrite?: boolean;
  requestedPersonalPlugins?: boolean;
  available_agents?: Array<Pick<RegisteredAgentSummary, 'agent_code' | 'display_name' | 'handle'> & Partial<Pick<RegisteredAgentSummary, 'revoked_at'>>>;
}

type McpAgentBinding = { agent_code?: never; new_agent?: never }
  | { agent_code: string; new_agent?: never }
  | { agent_code?: never; new_agent: CreateRegisteredAgentInput };

export type McpAuthorizationDecision = { decision: 'deny' } | (Omit<CreateMcpConnectionInput, 'name'> & { decision: 'allow' } & McpAgentBinding);

function authorizationRequestPath(request: string): string {
  return `/mcp/oauth/requests/${encodeURIComponent(request)}`;
}

export function getMcpAuthorizationRequest(request: string, signal?: AbortSignal): Promise<McpAuthorizationRequest> {
  return fetchEnvelope(authorizationRequestPath(request), { signal, cache: 'no-store' });
}

export function decideMcpAuthorization(request: string, input: McpAuthorizationDecision): Promise<{ redirectUrl: string }> {
  return fetchEnvelope(authorizationRequestPath(request), { method: 'POST', body: JSON.stringify(input), cache: 'no-store' });
}

export function listMcpConnections(signal?: AbortSignal): Promise<McpConnection[]> {
  return fetchEnvelope('/account/mcp-connections', { signal, cache: 'no-store' });
}

export function createMcpConnection(input: CreateMcpConnectionInput): Promise<NewMcpConnection> {
  return fetchEnvelope('/account/mcp-connections', { method: 'POST', body: JSON.stringify(input), cache: 'no-store' });
}

export function revokeMcpConnection(code: string): Promise<unknown> {
  return fetchEnvelope(`/account/mcp-connections/${encodeURIComponent(code)}`, { method: 'DELETE', cache: 'no-store' });
}
