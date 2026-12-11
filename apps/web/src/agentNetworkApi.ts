import type {
  A2ACollabScope, AdoptThreadConclusionInput, CollabThreadDetail, CollabThreadSummary, CreateRegisteredAgentInput,
  CreateThreadRulingInput, PublishPrivateExcerptInput, RegisteredAgentSummary, ResolveDelegationGateInput,
  TaskAgentCollabSummary, UpdateRegisteredAgentInput,
} from '../../../packages/contracts/src/agent-network';
import { fetchEnvelope } from './api';

export const agentFleetKey = (userCode: string) => ['agent-fleet', userCode] as const;
export const agentCollabKey = (userCode: string) => ['agent-collab', userCode] as const;
export const taskAgentCollabKey = (userCode: string, taskCode: string) => [...agentCollabKey(userCode), 'task-summary', taskCode] as const;

function querySuffix(params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
  return query.size ? `?${query}` : '';
}

function write<T>(path: string, method: 'POST' | 'PATCH' | 'PUT', input: object) {
  return fetchEnvelope<T>(path, { method, cache: 'no-store', body: JSON.stringify(input) });
}

export function listRegisteredAgents(project?: string, signal?: AbortSignal) {
  return fetchEnvelope<RegisteredAgentSummary[]>(`/agents${querySuffix({ project })}`, { signal, cache: 'no-store' });
}

export async function createRegisteredAgent(input: CreateRegisteredAgentInput) {
  const result = await write<{ agent: RegisteredAgentSummary }>('/agents', 'POST', input);
  return result.agent;
}

export function updateRegisteredAgent(agentCode: string, input: UpdateRegisteredAgentInput) {
  return write<RegisteredAgentSummary>(`/agents/${encodeURIComponent(agentCode)}`, 'PATCH', input);
}

export function setAgentProjectBinding(projectCode: string, agentCode: string, enabled: boolean) {
  return write<RegisteredAgentSummary>(`/projects/${encodeURIComponent(projectCode)}/agents/${encodeURIComponent(agentCode)}/binding`, 'PUT', { enabled });
}

type CollabFilters = { scope?: A2ACollabScope; project?: string; task?: string; q?: string };

export async function listCollabThreads(filters: CollabFilters = {}, signal?: AbortSignal) {
  const result = await fetchEnvelope<{ threads: CollabThreadSummary[] }>(`/agent-collab/threads${querySuffix(filters)}`, { signal, cache: 'no-store' });
  return result.threads;
}

function threadPath(code: string) {
  return `/agent-collab/threads/${encodeURIComponent(code)}`;
}

export function getCollabThread(code: string, signal?: AbortSignal) {
  return fetchEnvelope<CollabThreadDetail>(threadPath(code), { signal, cache: 'no-store' });
}

export function resolveDelegationGate(messageCode: string, input: ResolveDelegationGateInput) {
  return write<CollabThreadDetail>(`/agent-collab/messages/${encodeURIComponent(messageCode)}/gate`, 'POST', input);
}

export function createThreadRuling(code: string, input: CreateThreadRulingInput) {
  return write<CollabThreadDetail>(`${threadPath(code)}/rulings`, 'POST', input);
}

export function publishPrivateExcerpt(code: string, input: PublishPrivateExcerptInput) {
  return write<CollabThreadDetail>(`${threadPath(code)}/publish-excerpt`, 'POST', input);
}

export function adoptThreadConclusion(code: string, input: AdoptThreadConclusionInput) {
  return write<CollabThreadDetail>(`${threadPath(code)}/adopt`, 'POST', input);
}

export function getTaskAgentCollabSummary(taskCode: string, signal?: AbortSignal) {
  return fetchEnvelope<TaskAgentCollabSummary>(`/tasks/${encodeURIComponent(taskCode)}/agent-collab-summary`, { signal, cache: 'no-store' });
}
