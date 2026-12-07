import { and, eq } from 'drizzle-orm';
import { ExperienceProposeInput, type ExperienceView, type TestCaseContent } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { createMemoryExperienceUseCases } from './memory-experiences.js';
import { quotedInSource } from './memory-tokenizer.js';

// A native observation may be recorded privately without classifying or sharing
// the surrounding conversation. The complete action and result must match the source.
export function parseTestObservation(text: string) {
  const match = /^实测记录\s+([0-9A-HJKMNP-TV-Z]{20})[：:]\s*([^\r\n]+?)\s*→\s*([^\r\n]+)$/u.exec(text.trim());
  return match ? { source: match[1], action: match[2]?.trim(), actual: match[3]?.trim() } : null;
}

type Actor = { projectCode: string; principalCode: string };

function captureReceipt(view: ExperienceView, paused = view.recallPaused === true) {
  const { experience, source, revision, state } = view;
  return { experience, source, revision, ...(paused ? { recallPaused: true as const } : { state }) };
}

export async function readCapturedExperience(db: Db, actor: Actor, receipt: string, projectId: bigint, principalId: bigint) {
  const { memoryExperienceEvents: events, memoryExperienceRevisions: revisions, projects } = schema;
  const [event] = await db.select({ source: revisions.code, recallEnabled: projects.experience_recall_enabled }).from(events)
    .innerJoin(revisions, eq(revisions.id, events.revision_id)).innerJoin(projects, eq(projects.id, events.project_id))
    .where(and(eq(events.project_id, projectId), eq(events.principal_id, principalId), eq(events.event_key, 'capture:' + receipt))).limit(1);
  if (!event) return null;
  const current = await createMemoryExperienceUseCases(db).read({ projectCode: actor.projectCode, principalCode: actor.principalCode,
    scope: 'personal', experience: event.source });
  return current && captureReceipt(current, !event.recallEnabled);
}

// Hook and queue share the same accepted fragments. A test reference alone
// cannot establish which observation or action the author intended to retain.
export async function captureObservedExperience(db: Db, actor: Actor,
  receipt: string, parts: readonly { kind: string; text: string }[]) {
  const observations = parts.filter(part => part.kind === 'discussion' || part.kind === 'test_observation');
  const codes = new Set(observations.flatMap(part => part.text.match(/(?<![A-Za-z0-9])[0-9A-HJKMNP-TV-Z]{20}(?![A-Za-z0-9])/g) ?? []));
  const [code] = codes;
  if (!code || codes.size !== 1) return;
  const { testExecutionResults: results, testExecutions: runs, projects } = schema;
  const [result] = await db.select({ snapshot: results.snapshot_json, actual: results.actual_result,
    environment: runs.environment, version: runs.tested_version }).from(results)
    .innerJoin(runs, eq(results.execution_id, runs.id)).innerJoin(projects, eq(runs.project_id, projects.id))
    .where(and(eq(projects.code, actor.projectCode), eq(results.code, code), eq(results.result, 'pass'))).limit(1);
  if (!result) return;
  let snapshot: Partial<TestCaseContent> | null;
  try { snapshot = JSON.parse(result.snapshot) as Partial<TestCaseContent> | null; }
  catch { return; }
  if (!Array.isArray(snapshot?.steps) || snapshot.steps.length !== 1) return;
  const action = snapshot.steps[0]?.action;
  if (!action || !result.actual.trim() || !observations.some(part => {
    if (part.kind === 'discussion') return part.text.includes(code) && quotedInSource(part.text, action) && quotedInSource(part.text, result.actual);
    const stated = parseTestObservation(part.text);
    return stated?.source === code && stated.action === action.trim() && stated.actual === result.actual.trim();
  })) return;
  const draft = ExperienceProposeInput.safeParse({ eventId: 'capture:' + receipt, scope: 'personal',
    conditions: { system: result.environment, version: result.version, symptom: snapshot.title },
    recommendation: action, observation: result.actual, evidence: [{ kind: 'test_result', source: code, quote: result.actual }] });
  if (!draft.success) return;
  try {
    const captured = await createMemoryExperienceUseCases(db).propose({ ...draft.data, projectCode: actor.projectCode, principalCode: actor.principalCode });
    return captureReceipt(captured);
  } catch (error) {
    // A superseded observation or withdrawn experience must not discard the
    // other, independently accepted fragments of an ordinary capture.
    if (!(error instanceof DomainError) || !['memory_experience_evidence_invalid', 'memory_experience_unavailable'].includes(error.code)) throw error;
  }
}
