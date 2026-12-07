import { fetchEnvelope } from './api';
import { ApiError } from './apiError';
import type { ExperienceListInput, ExperienceManageInput, ExperienceReadInput, ExperienceView } from '../../../packages/contracts/src/memory-experiences';

export type { ExperienceConditions, ExperienceEvidence, ExperienceManageInput, ExperienceView } from '../../../packages/contracts/src/memory-experiences';
export type ExperienceLocation = { ownerCode: string; projectCode: string; scope: ExperienceView['scope'] };

const baseKey = ({ ownerCode, projectCode, scope }: ExperienceLocation) => ['experiences', ownerCode, projectCode, scope] as const;
export const experienceListKey = (location: ExperienceLocation, cursor?: string) => [...baseKey(location), 'list', ...(cursor ? [cursor] : [])] as const;
export const experienceDetailKey = (location: ExperienceLocation, experience: string) => [...baseKey(location), 'detail', experience] as const;
export const experienceHistoryKey = (location: ExperienceLocation, experience: string) => [...baseKey(location), 'history', experience] as const;

function post<T>(location: ExperienceLocation, action: 'list' | 'read' | 'history' | 'manage', input: { scope: ExperienceView['scope'] }, signal?: AbortSignal) {
  return fetchEnvelope<T>(`/projects/${encodeURIComponent(location.projectCode)}/memory/experiences/${action}`, {
    method: 'POST', body: JSON.stringify(input), signal,
  });
}

function checked(value: ExperienceView, location: ExperienceLocation, experience?: string) {
  if (!value || value.scope !== location.scope || (experience && value.experience !== experience)) {
    throw new ApiError('api_bad_response', '经验与所选范围不一致。', 502);
  }
  return value;
}

export async function listExperiences(location: ExperienceLocation, signal?: AbortSignal, cursor?: string) {
  const input: ExperienceListInput = { scope: location.scope, ...(cursor ? { cursor } : {}) };
  return (await post<ExperienceView[]>(location, 'list', input, signal)).map(item => checked(item, location));
}

export async function readExperience(location: ExperienceLocation, experience: string, signal?: AbortSignal) {
  const target: ExperienceReadInput = { scope: location.scope, experience };
  return checked(await post<ExperienceView>(location, 'read', target, signal), location, experience);
}

export async function experienceHistory(location: ExperienceLocation, experience: string, signal?: AbortSignal) {
  const target: ExperienceReadInput = { scope: location.scope, experience };
  return (await post<ExperienceView[]>(location, 'history', target, signal)).map(item => checked(item, location, experience));
}

export async function manageExperience(location: ExperienceLocation, input: ExperienceManageInput) {
  if (input.scope !== location.scope) throw new ApiError('experience_scope_mismatch', '经验与所选范围不一致。', 409);
  return checked(await post<ExperienceView>(location, 'manage', input), location, input.experience);
}
