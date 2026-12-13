import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { ExperienceConditions, ExperienceEvidence, ProjectMaterialSourceKind, TestCaseContent } from '@team-synergy/contracts';
import { schema, type Db } from '@team-synergy/persistence';
import { createMemorySliceUseCases } from './memory-slice-use-cases.js';
import { quotedInSource } from './memory-tokenizer.js';
import { assertProjectAccess } from './project-access.js';
import { loadCurrentProjectMaterialBodies, type AuthorizedMaterial } from './project-material-body.js';

type Actor = { principalCode: string; projectCode: string };
export interface ResolvedExperienceEvidence {
  anchor: string | null;
  anchors: string[];
  version: string;
  polarity: 'support' | 'contradict' | null;
  actualResult: string | null;
  observedAt: Date | null;
  executionCode?: string;
  observations?: string[];
  target?: { kind: 'material'; title: string; sourceKind: ProjectMaterialSourceKind; objectCode: string }
    | { kind: 'decision'; state: 'discussed' | 'confirmed'; text: string }
    | { kind: 'test_result'; title: string; caseCode: string };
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

// Load each cited source once for the authorized project. Quotes, conditions and
// the established observation are always checked separately for each claim.
type Check = { evidence: ExperienceEvidence; conditions: ExperienceConditions; recommendation: string; observations: string[] };
export async function resolveExperienceEvidence(db: Db, actor: Actor, scope: 'project' | 'personal', checks: Check[]) {
  const resolved = new Map<ExperienceEvidence, ResolvedExperienceEvidence>();
  if (!checks.length) return resolved;
  const [access] = await db.select({ projectId: schema.projects.id, userId: schema.users.id }).from(schema.projects)
    .innerJoin(schema.users, and(eq(schema.users.code, actor.principalCode), eq(schema.users.status, 'active'),
      eq(schema.users.pending_deletion, false), isNull(schema.users.deleted_at)))
    .where(and(eq(schema.projects.code, actor.projectCode), eq(schema.projects.status, 'active'))).limit(1);
  if (!access) return resolved;
  await assertProjectAccess(db, access.projectId, access.userId, 'read');

  const memory = new Map<string, Check[]>(), tests = new Map<string, Check[]>();
  for (const check of checks) {
    const map = check.evidence.kind === 'memory' ? memory : tests;
    const matches = map.get(check.evidence.source) ?? [];
    matches.push(check);
    map.set(check.evidence.source, matches);
  }
  const reader = createMemorySliceUseCases(db);
  const sources = [...memory.keys()];
  for (let start = 0; start < sources.length; start += 40) {
    const batch = sources.slice(start, start + 40);
    const rows = await reader.readSources({ ...actor, sources: batch, currentOnly: true, ...(scope === 'project' ? { scope } : {}) });
    const materials: AuthorizedMaterial[] = [];
    for (const code of batch) {
      const row = rows.find(item => item.source === code);
      if (!row || ('sourceKind' in row && row.sourceKind === 'project_digest')) continue;
      if ('sourceKind' in row && (row.sourceKind === 'project_material' || row.sourceKind === 'project_document')) {
        materials.push({ revisionCode: code, revision: row.sourceRevision, objectCode: row.documentCode,
          ...(row.sourceKind === 'project_material' ? { sourceKind: row.materialSourceKind, metadataHash: row.metadataHash } : { sourceKind: 'project' }) });
        continue;
      }
      verify(code, row.text, row.scope === 'project' && (row.state === 'discussed' || row.state === 'confirmed')
        ? { kind: 'decision', state: row.state, text: row.text } : undefined);
    }
    for await (const original of loadCurrentProjectMaterialBodies(db, access.projectId, materials)) {
      const { title, summary, sourceKind, objectCode, revisionCode } = original.metadata;
      verify(revisionCode, [title, summary, original.body].join('\n'), { kind: 'material', title, sourceKind, objectCode });
    }

    function verify(code: string, originalText: string, target: ResolvedExperienceEvidence['target']) {
      // Repeated citations can share an exact quote check against this version,
      // but never share the decision about a recommendation or observation.
      const quotes = new Map<string, boolean>();
      const matchesQuote = (value: string) => {
        const match = quotes.get(value) ?? (Boolean(value) && quotedInSource(originalText, value));
        quotes.set(value, match);
        return match;
      };
      for (const { evidence, conditions, recommendation, observations } of memory.get(code) ?? []) {
        if (!matchesQuote(evidence.quote)) continue;
        // A shared quote cannot authorize publication of conditions or advice absent from that original.
        if (scope === 'project' && !containsFields(originalText, [conditions.system, conditions.version, conditions.symptom, recommendation])) continue;
        resolved.set(evidence, { version: code, anchor: null, anchors: [], polarity: null, actualResult: null, observedAt: null,
          observations: observations.filter(matchesQuote), target });
      }
    }
  }
  const codes = [...tests.keys()];
  for (let start = 0; start < codes.length; start += 40) {
    const rows = await loadTestResults(db, access.projectId, codes.slice(start, start + 40));
    for (const row of rows) for (const check of tests.get(row.code) ?? []) {
      const result = resolveTest(row, check);
      if (result) resolved.set(check.evidence, result);
    }
  }
  return resolved;
}

async function loadTestResults(db: Db, projectId: bigint, sources: string[]) {
  const { testExecutions: exec, testExecutionResults: result, testCases } = schema;
  return db.select({ code: result.code, execution: exec.code, result: result.result, caseCode: result.case_code,
    task: exec.task_code, defect: result.defect_code, version: exec.tested_version, title: exec.title,
    environment: exec.environment, actual: result.actual_result, notes: result.notes,
    snapshot: result.snapshot_json, created: exec.created_at }).from(result)
    .innerJoin(exec, eq(exec.id, result.execution_id))
    .innerJoin(testCases, and(eq(testCases.code, result.case_code), eq(testCases.project_id, exec.project_id),
      eq(testCases.current_revision, result.case_revision)))
    .where(and(eq(exec.project_id, projectId), inArray(result.code, sources)));
}

function resolveTest(row: Awaited<ReturnType<typeof loadTestResults>>[number],
  { conditions, evidence, recommendation }: Check): ResolvedExperienceEvidence | null {
  if ((row.result !== 'pass' && row.result !== 'fail') || !row.actual.trim()) return null;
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
    polarity: attributable ? verdict : null, actualResult: row.actual, observedAt, executionCode: row.execution,
    target: { kind: 'test_result', title: row.title, caseCode: row.caseCode } };
}
