import { fetchEnvelope } from './api';
import { ApiError } from './apiError';
import type { ExperienceListInput, ExperienceProposeInput, ExperienceOutcomeInput, ExperienceManageInput, ExperienceReadInput, ExperienceView } from '../../../packages/contracts/src/memory-experiences';
import { isPublicCode, PUBLIC_CODE_BYTE_LENGTH, publicCodeFromBytes } from '../../../packages/contracts/src/public-code';

export type { ExperienceConditions, ExperienceEvidence, ExperienceManageInput, ExperienceView } from '../../../packages/contracts/src/memory-experiences';
export type ExperienceLocation = { ownerCode: string; projectCode: string; scope: ExperienceView['scope'] };

export type ExperienceDraft = Pick<ExperienceProposeInput, 'conditions' | 'observation' | 'recommendation' | 'evidence'>;
export type ExperienceTarget = Pick<ExperienceOutcomeInput, 'experience' | 'expectedRevision'>;
export const experienceStateLabel = { clue: '线索', verified: '已验证经验', needs_review: '待复核', withdrawn: '已撤回' } as const;
export const experiencePreflightKey = (ownerCode: string, project: string) => ['experience-preflight', ownerCode, project] as const;

export function experiencePreflight(projectCode: string, signal?: AbortSignal) {
  return fetchEnvelope<{ serviceEnabled: boolean; allowed: boolean }>(
    `/projects/${encodeURIComponent(projectCode)}/memory/capture-preflight`, { signal, cache: 'no-store' });
}

export function newExperienceEventId() {
  return 'web.' + publicCodeFromBytes(crypto.getRandomValues(new Uint8Array(PUBLIC_CODE_BYTE_LENGTH)));
}

export function matchesExperience(current: ExperienceView, draft: ExperienceDraft) {
  const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  return current.scope === 'project' && current.state !== 'withdrawn' && !!current.conditions?.system
    && (['system', 'version', 'symptom'] as const).every(key => normalize(current.conditions[key]) === normalize(draft.conditions[key]))
    && normalize(current.recommendation) === normalize(draft.recommendation);
}


export function experienceEvidenceLabel(item: Pick<ExperienceView['evidence'][number], 'outcome' | 'requiresReview'> & { readable?: boolean }) {
  if (item.readable === false) return '来源已不可用';
  if (item.requiresReview) return '观察结果待复核';
  return item.outcome === 'support' ? '支持证据' : item.outcome === 'contradict' ? '反证' : '背景线索';
}

export const experienceKey = ({ ownerCode, projectCode, scope }: ExperienceLocation) => ['experiences', ownerCode, projectCode, scope] as const;
export const experienceListKey = (location: ExperienceLocation, cursor?: string) => [...experienceKey(location), 'list', ...(cursor ? [cursor] : [])] as const;
export const experienceDetailKey = (location: ExperienceLocation, experience: string) => [...experienceKey(location), 'detail', experience] as const;
export const experienceHistoryKey = (location: ExperienceLocation, experience: string) => [...experienceKey(location), 'history', experience] as const;

function post<T>(location: ExperienceLocation, action: 'list' | 'read' | 'history' | 'manage' | 'propose' | 'outcome', input: { scope: ExperienceView['scope'] }, signal?: AbortSignal) {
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

// The generic proposal API deduplicates by conditions and recommendation.
// A matching experience alone is not a receipt for this particular result.
export async function saveTestExperience(location: ExperienceLocation, draft: ExperienceDraft, eventId: string, target?: ExperienceTarget) {
  if (location.scope !== 'project') throw new ApiError('experience_scope_mismatch', '经验与所选范围不一致。', 409);
  const base = { eventId, scope: 'project' as const, observation: draft.observation, evidence: draft.evidence };
  const input: ExperienceOutcomeInput | ExperienceProposeInput = target
    ? { ...base, ...target, outcome: 'support' }
    : { ...base, conditions: draft.conditions, recommendation: draft.recommendation };
  const receipt = checked(await post<ExperienceView>(location, target ? 'outcome' : 'propose', input), location, target?.experience);
  if (!isPublicCode(receipt.experience)) throw new ApiError('api_bad_response', 'Invalid experience receipt', 502);

  // Paused projects return only identifiers. Fetching the current record also handles retries.
  const saved = receipt.recallPaused ? await readExperience(location, receipt.experience) : receipt;
  if (!saved.evidence?.length) throw new ApiError('memory_experience_unavailable', '经验不可用', 404);
  if (!matchesExperience(saved, draft)) throw new ApiError('memory_experience_revision_conflict', '经验已变化', 409);
  const retained = draft.evidence.every(item => saved.evidence.some(row => row.kind === item.kind &&
    row.source === item.source && row.quote === item.quote && row.outcome !== 'contradict'));
  if (!retained) {
    if (target) throw new ApiError('memory_experience_evidence_invalid', '未能保留本次证据', 422);
    throw new ApiError('memory_experience_duplicate', '已有相同条件与建议的经验', 409, { experience: saved.experience });
  }
  return receipt.recallPaused ? { ...saved, recallPaused: true as const } : saved;
}
