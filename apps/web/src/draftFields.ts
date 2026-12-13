export type DraftChoices<T extends object> = Partial<Record<keyof T, 'mine' | 'latest'>>;

// Compare the editable projections only. Treat ordered lists and diagram sources as whole fields.
export function sameDraftValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameDraftValue(item, b[i]));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && sameDraftValue(Reflect.get(a, key), Reflect.get(b, key)));
}

export function mergeDraftFields<T extends object>(base: T, draft: T, latest: T, choices: DraftChoices<T> = {}) {
  const keys = Object.keys(base) as (keyof T)[];
  const changed = keys.filter(key => !sameDraftValue(base[key], latest[key]));
  const conflicts = changed.filter(key => !sameDraftValue(base[key], draft[key]) && !sameDraftValue(draft[key], latest[key]));
  const merged = { ...draft };
  for (const key of changed) {
    if (!conflicts.includes(key) || choices[key] === 'latest') merged[key] = latest[key];
  }
  return { changed, conflicts, latest, draft: conflicts.some(key => !choices[key]) ? null : merged };
}
