import { and, eq, isNull } from 'drizzle-orm';
import type { ExperienceConditions, ExperienceEvidence, TestCaseContent } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { createMemorySliceUseCases } from './memory-slice-use-cases.js';
import { quotedInSource } from './memory-tokenizer.js';
import { assertProjectAccess } from './project-access.js';
import { loadProjectMaterialBody } from './project-material-body.js';

type Actor = { principalCode: string; projectCode: string };
export interface ResolvedExperienceEvidence {
  anchor: string | null;
  anchors: string[];
  version: string;
  polarity: 'support' | 'contradict' | null;
  actualResult: string | null;
  observedAt: Date | null;
}

function normalized(value: string) {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

// Free text has no safe general entailment rule. Compare the complete field, since
// a shared substring can omit a negation, change a unit, or describe another step.
export function matchesRecordedText(actual: string, claim: string) {
  return Boolean(claim) && actual.normalize('NFC').trim() === claim.normalize('NFC').trim();
}

function containsFields(source: string, fields: string[]) {
  const text = normalized(source);
  const identifier = /[a-z0-9_]/u;
  return fields.every(value => {
    const term = normalized(value);
    if (!term) return false;
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
      const end = at + term.length;
      if (identifier.test(term.charAt(0)) && identifier.test(text.charAt(at - 1))) continue;
      if (identifier.test(term.charAt(term.length - 1)) && identifier.test(text.charAt(end))) continue;
      if (/\d$/u.test(term) && /^\.\d/u.test(text.slice(end, end + 2))) continue;
      return true;
    }
    return false;
  });
}

// A document explains a suggestion. Only a versioned, attributable execution
// can establish an independent observation under the stated conditions.
export async function resolveExperienceEvidence(db: Db, actor: Actor, scope: 'project' | 'personal',
  conditions: ExperienceConditions, evidence: ExperienceEvidence, recommendation: string): Promise<ResolvedExperienceEvidence | null> {
  const [access] = await db.select({ projectId: schema.projects.id, userId: schema.users.id }).from(schema.projects)
    .innerJoin(schema.users, and(eq(schema.users.code, actor.principalCode), eq(schema.users.status, 'active'),
      eq(schema.users.pending_deletion, false), isNull(schema.users.deleted_at)))
    .where(and(eq(schema.projects.code, actor.projectCode), eq(schema.projects.status, 'active'))).limit(1);
  if (!access) return null;
  await assertProjectAccess(db, access.projectId, access.userId, 'read');

  if (evidence.kind === 'memory') {
    const rows = await createMemorySliceUseCases(db).readSources({ ...actor, sources: [evidence.source],
      currentOnly: true, ...(scope === 'project' ? { scope } : {}) });
    const row = rows.find(item => item.source === evidence.source);
    if (!row || ('sourceKind' in row && row.sourceKind === 'project_digest')) return null;
    let originalText = row.text;
    if ('sourceKind' in row && (row.sourceKind === 'project_material' || row.sourceKind === 'project_document')) {
      try {
        const original = await loadProjectMaterialBody(db, access.projectId, { sourceCitation: evidence.source });
        if (!original.current || original.metadata.status !== 'active' || original.body === null) return null;
        originalText = [original.metadata.title, original.metadata.summary, original.body].join('\n');
      } catch (error) {
        if (error instanceof DomainError && error.code === 'material_not_found') return null;
        throw error;
      }
    }
    if (!quotedInSource(originalText, evidence.quote)) return null;
    // A shared quote cannot authorize publication of conditions or advice absent from that original.
    if (scope === 'project' && !containsFields(originalText, [conditions.system, conditions.version, conditions.symptom, recommendation])) return null;
    return { version: evidence.source, anchor: null, anchors: [], polarity: null, actualResult: null, observedAt: null };
  }

  const { testExecutions: exec, testExecutionResults: result, testCases } = schema;
  const [row] = await db.select({ code: result.code, execution: exec.code, result: result.result,
    task: exec.task_code, defect: result.defect_code, version: exec.tested_version, title: exec.title,
    environment: exec.environment, actual: result.actual_result, notes: result.notes,
    snapshot: result.snapshot_json, created: exec.created_at }).from(result)
    .innerJoin(exec, eq(exec.id, result.execution_id))
    .innerJoin(testCases, and(eq(testCases.code, result.case_code), eq(testCases.project_id, exec.project_id),
      eq(testCases.current_revision, result.case_revision)))
    .where(and(eq(exec.project_id, access.projectId), eq(result.code, evidence.source))).limit(1);
  if (!row || (row.result !== 'pass' && row.result !== 'fail') || !row.actual.trim()) return null;
  const quotesResult = matchesRecordedText(row.actual, evidence.quote);
  if (!quotesResult && !quotedInSource(row.actual + '\n' + row.notes, evidence.quote)) return null;
  let snapshot: Partial<TestCaseContent> | null;
  try { snapshot = JSON.parse(row.snapshot) as Partial<TestCaseContent> | null; }
  catch { return null; }
  if (!snapshot || !Array.isArray(snapshot.steps) ||
      !snapshot.steps.some(step => typeof step?.action === 'string' && matchesRecordedText(step.action, recommendation))) return null;
  if (normalized(row.version) !== normalized(conditions.version)) return null;
  const sameConditions = normalized(row.environment) === normalized(conditions.system) &&
    typeof snapshot.title === 'string' && normalized(snapshot.title) === normalized(conditions.symptom);
  if (!sameConditions) {
    // Free-form mentions can explain a lead, but cannot establish the conditions of an execution.
    const context = [row.title, row.environment, row.actual, row.notes, snapshot.title,
      snapshot.summary, snapshot.preconditions, snapshot.notes_markdown,
      ...snapshot.steps.flatMap(step => [step?.action, step?.expected])].join(' ');
    if (!containsFields(context, [conditions.system, conditions.symptom])) return null;
  }
  const observedAt = new Date(row.created);
  if (!Number.isFinite(observedAt.getTime())) return null;
  // Test executions record a case-level verdict; multiple actions have no separate result.
  const attributable = sameConditions && snapshot.steps.length === 1 && quotesResult;
  const verdict = row.result === 'pass' ? 'support' : 'contradict';
  const roots = [row.task && 'task:' + row.task, row.defect && 'defect:' + row.defect].filter((v): v is string => Boolean(v));
  return { version: row.code, anchor: roots[0] ?? null, anchors: roots.length ? [...roots, 'execution:' + row.execution] : [],
    polarity: attributable ? verdict : null, actualResult: row.actual, observedAt };
}
