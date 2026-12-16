import type {
  AgentExecutorRole, AgentExecutorSummary, AgentIdentityRevision, AgentRuntime, AdoptThreadConclusionInput, CollabThreadDetail,
  CollabThreadFilters, CollabThreadSummary, CreateRegisteredAgentInput,
  CreateThreadRulingInput, ProjectSharedAgentCard, PublishPrivateExcerptInput, RegisteredAgentSummary, ResolveDelegationGateInput,
  TaskAgentCollabSummary, UpdateRegisteredAgentInput,
} from '../../../packages/contracts/src/agent-network';
import type { AgentSkills, AgentSkillsInput } from '../../../packages/contracts/src/agent-skills';
import type {
  AgentCollaborationAction, AgentCollaborationDetail, AgentCollaborationOptions, AgentCollaborationSummary, CreateAgentCollaboration,
} from '../../../packages/contracts/src/agent-collaboration';
import type { WorkEventInput, WorkThread, WorkThreadDetail, WorkEvent } from '../../../packages/contracts/src/agent-work';
import { isPublicCode } from '../../../packages/contracts/src/public-code';
import { fetchEnvelope, fetchWebResource } from './api';
import { ApiError } from './apiError';

export const agentFleetKey = (userCode: string) => ['agent-fleet', userCode] as const;
export const agentCollabKey = (userCode: string) => ['agent-collab', userCode] as const;
export const agentSessionKey = (userCode: string, project: string) => [...agentCollabKey(userCode), 'sessions', project] as const;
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

export function getAgentRuntime(agentCode: string, project?: string, signal?: AbortSignal) {
  return fetchEnvelope<AgentRuntime>(`/agents/${encodeURIComponent(agentCode)}/runtime${querySuffix({ project })}`, { signal, cache: 'no-store' });
}

export type AgentWorkScope = { project?: string; scope?: 'personal' };
const workPath = (agentCode: string) => `/agents/${encodeURIComponent(agentCode)}/work`;

export function listAgentWork(agentCode: string, filters: AgentWorkScope & { day?: string; timezone: string },
  cursor?: string, signal?: AbortSignal) {
  return fetchEnvelope<{ threads: WorkThread[]; has_more: boolean }>(
    workPath(agentCode) + querySuffix({ ...filters, cursor, limit: '12' }), { signal, cache: 'no-store' });
}

export function readAgentWork(agentCode: string, threadCode: string, scope: AgentWorkScope, cursor?: string, signal?: AbortSignal) {
  return fetchEnvelope<WorkThreadDetail>(
    `${workPath(agentCode)}/${encodeURIComponent(threadCode)}${querySuffix({ ...scope, cursor, limit: '20' })}`,
    { signal, cache: 'no-store' });
}

export function recordAgentWork(agentCode: string, input: WorkEventInput) {
  return write<{ thread: WorkThread; event: WorkEvent; duplicate: boolean }>(workPath(agentCode) + '/events', 'POST', input);
}

export function sleepAgentWork(agentCode: string, threadCode: string) {
  return write<{ thread: WorkThread; processed: boolean }>(workPath(agentCode) + '/sleep', 'POST', { thread_code: threadCode });
}

export function forgetAgentWork(agentCode: string, threadCode: string) {
  return fetchEnvelope<{ forgotten: true }>(`${workPath(agentCode)}/${encodeURIComponent(threadCode)}`, {
    method: 'DELETE', cache: 'no-store',
  });
}

interface AgentDirectoryPage {
  agents: ProjectSharedAgentCard[];
  has_more: boolean;
  next_cursor?: string;
}

export async function listProjectAgents(projectCode: string, cursor?: string, signal?: AbortSignal): Promise<AgentDirectoryPage> {
  if (!isPublicCode(projectCode) || (cursor !== undefined && !isPublicCode(cursor))) {
    throw new ApiError('invalid_request', 'Invalid project or cursor', 400);
  }
  const limit = 12;
  const page = await fetchEnvelope<AgentDirectoryPage>(
    `/projects/${encodeURIComponent(projectCode)}/agents${querySuffix({ limit: String(limit), cursor })}`,
    { signal, cache: 'no-store' });
  // A shared directory can change between pages. A stale or repeated anchor
  // must not be treated as permission to keep using an earlier response.
  if (!Array.isArray(page?.agents) || page.agents.length > limit || typeof page.has_more !== 'boolean'
    || page.agents.some(agent => !isPublicCode(agent?.agent_code) || agent.agent_code === cursor)
    || new Set(page.agents.map(agent => agent.agent_code)).size !== page.agents.length
    || (page.has_more ? !isPublicCode(page.next_cursor) || page.next_cursor !== page.agents.at(-1)?.agent_code
      : page.next_cursor != null)) {
    throw new ApiError('api_bad_response', 'Invalid agent directory page', 502);
  }
  return page;
}

export async function createRegisteredAgent(input: CreateRegisteredAgentInput) {
  const result = await write<{ agent: RegisteredAgentSummary }>('/agents?issue_inbound_token=false', 'POST', input);
  return result.agent;
}

export function updateRegisteredAgent(agentCode: string, input: UpdateRegisteredAgentInput) {
  return write<RegisteredAgentSummary>(`/agents/${encodeURIComponent(agentCode)}`, 'PATCH', input);
}

const executorPath = (agent: string, executor: string) => `/agents/${encodeURIComponent(agent)}/executors/${encodeURIComponent(executor)}`;

export function updateAgentExecutor(agent: string, executor: string, input: { paused: boolean } | { role: Exclude<AgentExecutorRole, 'backup'> }) {
  return write<AgentExecutorSummary>(executorPath(agent, executor), 'PATCH', input);
}

export function disconnectAgentExecutor(agent: string, executor: string) {
  return fetchEnvelope<{ disconnected: boolean }>(executorPath(agent, executor), { method: 'DELETE', cache: 'no-store' });
}

export function releaseAgentExecutors(agent: string, project: string) {
  return write<{ released: boolean }>(`/agents/${encodeURIComponent(agent)}/executors/release`, 'POST', { project_code: project });
}

export function setAgentProjectBinding(projectCode: string, agentCode: string, enabled: boolean) {
  return write<RegisteredAgentSummary>(`/projects/${encodeURIComponent(projectCode)}/agents/${encodeURIComponent(agentCode)}/binding`, 'PUT', { enabled });
}

export async function getAgentProtocolCard(agentCode: string, signal?: AbortSignal): Promise<object | null> {
  let data: unknown;
  try {
    data = await fetchWebResource(`/a2a/agents/${encodeURIComponent(agentCode)}/agent-card.json`, {
      signal, cache: 'no-store', headers: { Accept: 'application/json' },
    }, res => res.json().catch(() => null));
  } catch (error) {
    if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('无法读取 A2A AgentCard。');
  return data;
}

export function getPendingThreadCount(project?: string, signal?: AbortSignal) {
  return fetchEnvelope<{ thread_count: number; session_count?: number }>(`/agent-collab/pending-count${querySuffix({ project })}`, { signal, cache: 'no-store' });
}

export function pendingThreadQuery(userCode: string, project?: string) {
  return {
    queryKey: [...agentCollabKey(userCode), 'pending-count', project ?? null],
    queryFn: ({ signal }: { signal: AbortSignal }) => getPendingThreadCount(project, signal),
    staleTime: 30_000,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
  };
}

export async function listCollabThreads(filters: CollabThreadFilters = {}, signal?: AbortSignal) {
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

const sessionsPath = '/agent-collab/sessions';

export async function listAgentSessions(project: string, task?: string, signal?: AbortSignal) {
  const data = await fetchEnvelope<{ sessions: AgentCollaborationSummary[] }>(
    sessionsPath + querySuffix({ project, task }), { signal, cache: 'no-store' });
  return data.sessions;
}

export function getAgentSessionOptions(project: string, signal?: AbortSignal) {
  return fetchEnvelope<AgentCollaborationOptions>(sessionsPath + '/options' + querySuffix({ project }), { signal, cache: 'no-store' });
}

export function getAgentSession(project: string, code: string, signal?: AbortSignal) {
  return fetchEnvelope<AgentCollaborationDetail>(`${sessionsPath}/${encodeURIComponent(code)}${querySuffix({ project })}`, { signal, cache: 'no-store' });
}

export function startAgentSession(input: CreateAgentCollaboration) {
  return write<AgentCollaborationDetail>(sessionsPath, 'POST', input);
}

export function updateAgentSession(project: string, input: AgentCollaborationAction) {
  return write<AgentCollaborationDetail>(
    `${sessionsPath}/${encodeURIComponent(input.collaboration_code)}/actions${querySuffix({ project })}`, 'POST', input);
}

export function readIdentityHistory(code: string, signal?: AbortSignal) {
  return fetchEnvelope<{ revisions: AgentIdentityRevision[] }>(`/agents/${encodeURIComponent(code)}/history`, { signal, cache: 'no-store' });
}

export function clearIdentityHistory(code: string) {
  return fetchEnvelope<{ deleted: number }>(`/agents/${encodeURIComponent(code)}/history`, { method: 'DELETE', cache: 'no-store' });
}

function agentSkillsPath(code: string, project?: string) {
  return `/agents/${encodeURIComponent(code)}/skills${querySuffix({ project })}`;
}

export function readAgentSkills(code: string, project?: string, signal?: AbortSignal) {
  return fetchEnvelope<AgentSkills>(agentSkillsPath(code, project), { signal, cache: 'no-store' });
}

export function equipAgentSkills(code: string, project: string | undefined, input: AgentSkillsInput) {
  return write<AgentSkills>(agentSkillsPath(code, project), 'PUT', input);
}
