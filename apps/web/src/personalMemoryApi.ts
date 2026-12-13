import { fetchEnvelope } from './api';
import { ApiError } from './apiError';
import { t } from './i18n.ts';
import type { PersonalMemorySummary, PersonalMemorySummaryListView, PersonalMemoryView } from '../../../packages/contracts/src/memory';

export type { PersonalMemoryListView, PersonalMemoryView } from '../../../packages/contracts/src/memory';
export type PersonalMemoryFilter = 'active' | 'withdrawn' | 'all';
export type PersonalMemoryEdit = { expectedRevision: number; text: string; reason?: string };
export type PersonalMemoryWithdraw = { expectedRevision: number; reason?: string };
export type PersonalMemoryRenew = { expectedRevision: number };
export const personalMemoryQueryKey = (owner: string) => ['personal-memory', owner] as const;
export const personalMemoryListKey = (owner: string, status: PersonalMemoryFilter, project?: string, cursor?: string, search = '') =>
  [...personalMemoryQueryKey(owner), 'list', status, project ?? '', cursor ?? '', search] as const;
export const personalMemoryDetailKey = (owner: string, source: string) => [...personalMemoryQueryKey(owner), 'detail', source] as const;
const base = '/memory/personal';
const location = (source: string) => `${base}/${encodeURIComponent(source)}`;

function checked<T extends PersonalMemorySummary>(value: T, source: string): T {
  if (!value || value.source !== source) throw new ApiError('memory_source_mismatch', '记忆详情与所选记录不一致，请重新读取。', 502);
  return value;
}

export function personalProjectLabel(value: { projectCode?: string; projectName?: string; historicalProject?: boolean }) {
  if (!value.historicalProject) return value.projectName ?? value.projectCode ?? '';
  return value.projectCode ? t('历史项目 · {code}', { code: value.projectCode }) : t('历史项目');
}

export function listPersonalMemory(status: PersonalMemoryFilter = 'active', projectCode?: string, cursor?: string, signal?: AbortSignal, search = '') {
  if (search) return fetchEnvelope<PersonalMemorySummaryListView>(`${base}/search`, {
    method: 'POST', signal, body: JSON.stringify({ status, projectCode, cursor, query: search, view: 'summary' }),
  });
  const query = new URLSearchParams({ status });
  if (projectCode) query.set('projectCode', projectCode);
  if (cursor) query.set('cursor', cursor);
  query.set('view', 'summary');
  return fetchEnvelope<PersonalMemorySummaryListView>(`${base}?${query}`, { signal });
}
export async function getPersonalMemory(source: string, signal?: AbortSignal) {
  return checked(await fetchEnvelope<PersonalMemoryView>(location(source), { signal }), source);
}
export function sameMemoryRevision(a: PersonalMemorySummary, b: PersonalMemorySummary) {
  return a.source === b.source && a.revision === b.revision && a.revisionSource === b.revisionSource
    && a.text === b.text && a.status === b.status && a.applicability === b.applicability && a.projectCode === b.projectCode;
}

export async function refreshPersonalMemory(source: string, cached?: PersonalMemoryView, signal?: AbortSignal) {
  if (cached?.source !== source) return getPersonalMemory(source, signal);
  const summary = checked(await fetchEnvelope<PersonalMemorySummary>(location(source) + '?view=summary', { signal }), source);
  // The project name can disappear and the projection can change without a new revision.
  return sameMemoryRevision(cached, summary) ? { ...summary, history: cached.history } : getPersonalMemory(source, signal);
}

export async function editPersonalMemory(source: string, input: PersonalMemoryEdit) {
  return checked(await fetchEnvelope<PersonalMemoryView>(location(source), { method: 'PATCH', body: JSON.stringify(input) }), source);
}
export async function withdrawPersonalMemory(source: string, input: PersonalMemoryWithdraw) {
  return checked(await fetchEnvelope<PersonalMemoryView>(location(source) + '/withdraw', { method: 'POST', body: JSON.stringify(input) }), source);
}
export async function renewPersonalMemory(source: string, input: PersonalMemoryRenew) {
  return checked(await fetchEnvelope<PersonalMemoryView>(location(source) + '/renew', { method: 'POST', body: JSON.stringify(input) }), source);
}
export function personalMemoryConflict(error: unknown) {
  return error instanceof ApiError && error.status === 409;
}
