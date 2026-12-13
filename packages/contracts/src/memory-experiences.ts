import { z } from 'zod';
import { PublicCodeSchema } from './schemas.js';

const field = (max: number) => z.string().trim().min(1).max(max).refine(text => !text.includes('\0'));
const scope = z.enum(['personal', 'project']);
const eventId = z.string().regex(/^[a-zA-Z0-9._:-]{1,160}$/);
export const ExperienceConditions = z.strictObject({ system: field(100), version: field(100), symptom: field(256) });
export type ExperienceConditions = z.infer<typeof ExperienceConditions>;
export const ExperienceEvidence = z.strictObject({
  kind: z.enum(['memory', 'test_result']), source: PublicCodeSchema, quote: field(600),
});
export type ExperienceEvidence = z.infer<typeof ExperienceEvidence>;
const evidence = z.array(ExperienceEvidence).min(1).max(8);
const draft = { conditions: ExperienceConditions, recommendation: field(800), observation: field(800), evidence };
const target = { scope, experience: PublicCodeSchema };
const revision = { ...target, expectedRevision: z.number().int().positive().safe(), eventId };

export const ExperienceListInput = z.strictObject({ scope, cursor: PublicCodeSchema.optional() });
export type ExperienceListInput = z.infer<typeof ExperienceListInput>;
export const ExperienceProposeInput = z.strictObject({ scope, eventId, ...draft });
export type ExperienceProposeInput = z.infer<typeof ExperienceProposeInput>;
export const ExperienceOutcomeInput = z.strictObject({ ...revision, outcome: z.enum(['support', 'contradict']),
  observation: draft.observation, evidence });
export type ExperienceOutcomeInput = z.infer<typeof ExperienceOutcomeInput>;
export const ExperienceManageInput = z.strictObject({ ...revision, operation: z.enum(['correct', 'withdraw', 'restore']),
  reason: field(500), conditions: draft.conditions.optional(), recommendation: draft.recommendation.optional(),
  observation: draft.observation.optional(), evidence: evidence.optional(),
}).superRefine((value, ctx) => {
  const edits = [value.conditions, value.recommendation, value.observation, value.evidence].filter(v => v !== undefined);
  if ((value.operation === 'correct' && !edits.length) || (value.operation === 'withdraw' && edits.length)) {
    ctx.addIssue({ code: 'custom', message: '纠正需要指定更新内容，撤回只需要原因。' });
  }
});
export type ExperienceManageInput = z.infer<typeof ExperienceManageInput>;
export const ExperienceReadInput = z.strictObject(target);
export type ExperienceReadInput = z.infer<typeof ExperienceReadInput>;
export const ExperienceSearchInput = z.strictObject({ scope, conditions: ExperienceConditions, query: field(256).optional() });
export type ExperienceSearchInput = z.infer<typeof ExperienceSearchInput>;

export interface ExperienceView {
  /** A successful agent write can be acknowledged while project recall is paused. */
  recallPaused?: true;
  experience: string;
  source: string;
  revision: number;
  scope: 'personal' | 'project';
  state: 'clue' | 'verified' | 'needs_review' | 'withdrawn';
  conditions: ExperienceConditions;
  recommendation: string;
  observation: string;
  evidence: Array<ExperienceEvidence & {
    outcome: 'support' | 'contradict' | 'context';
    requiresReview?: boolean;
    /** Read-only link for a currently accessible project test result. */
    executionCode?: string;
  }>;
  independentCount: number;
  reviewAt: string;
  canManage: boolean;
  cause?: 'propose' | 'record' | 'correct' | 'withdraw' | 'restore' | 'reconcile';
  reason?: string;
  createdAt?: string;
}
