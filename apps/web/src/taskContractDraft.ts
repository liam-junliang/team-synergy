import type { TaskDetail, UpdateTaskContractInput } from './api';
import { mergeDraftFields, sameDraftValue as same, type DraftChoices } from './draftFields';

const linkedCodes = (task: TaskDetail) => task.requirement_codes?.length
  ? task.requirement_codes : task.requirement_code ? [task.requirement_code] : [];

export function contractDraft(task: TaskDetail) {
  return {
    title: task.title,
    brief: task.brief ?? '',
    acceptance: task.acceptance.map(({ id, text }) => ({ id, text })),
    validation: task.validation_seams.join('\n'),
    paths: (task.scope?.writable_paths ?? []).join('\n'),
    requirements: linkedCodes(task),
  };
}

export type TaskContractDraft = ReturnType<typeof contractDraft>;
export type ContractField = keyof TaskContractDraft;
export type FieldChoices = DraftChoices<TaskContractDraft>;

export function hasDraftChanges(original: TaskDetail, draft: TaskContractDraft) {
  const base = contractDraft(original);
  return (Object.keys(base) as ContractField[]).some(key => !same(base[key], draft[key]));
}

export function mergeTaskDraft(original: TaskDetail, draft: TaskContractDraft, current: TaskDetail, choices: FieldChoices = {}) {
  return mergeDraftFields(contractDraft(original), draft, contractDraft(current), choices);
}

export function nextCriterionId(acceptance: TaskContractDraft['acceptance']) {
  const taken = new Set(acceptance.map(row => row.id.trim()));
  let n = 1;
  while (taken.has('AC-' + n)) n++;
  return 'AC-' + n;
}

export function prepareCriteria(input: TaskContractDraft['acceptance'], mode: 'edit' | 'requirement' | 'split') {
  const rows = input.map(({ id, text }) => ({ id: id.trim(), text: text.trim() }))
    .filter(row => mode === 'edit' || row.text);
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    if (!row.id) continue;
    if (ids.has(row.id)) duplicates.add(row.id);
    ids.add(row.id);
  }
  // Reserve explicitly entered IDs even when they occur after an empty one.
  let n = 1;
  for (const row of rows) {
    if (!row.id && mode !== 'edit') {
      while (ids.has('AC-' + n)) n++;
      row.id = 'AC-' + n++;
    }
  }
  const valid = duplicates.size === 0 && (mode === 'requirement' || rows.length > 0)
    && rows.every(row => row.id && row.text);
  return { rows, duplicates, valid };
}

const lines = (value: string) => value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

export function contractUpdate(original: TaskDetail, draft: TaskContractDraft): UpdateTaskContractInput | null {
  const title = draft.title.trim();
  const { rows: acceptance, valid } = prepareCriteria(draft.acceptance, 'edit');
  if (!title || !valid) return null;
  const paths = lines(draft.paths);
  return {
    base_snapshot: original.base_snapshot, title, brief: draft.brief.trim(), acceptance,
    validation_seams: lines(draft.validation),
    scope: paths.length ? { writable_paths: paths } : null,
    ...(!same(linkedCodes(original), draft.requirements) ? { requirement_codes: draft.requirements } : {}),
  };
}
