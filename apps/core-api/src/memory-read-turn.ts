import { createMemoryExperienceUseCases, createMemoryReadTurnUseCases, createMemorySliceUseCases, createProjectMaterialQueryUseCases,
  resolveCurrentProjectMaterialSource } from '@team-synergy/application';
import { MemoryReadTurnInput } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';

type SourceLookup = { principalCode: string; projectCode: string; sources: string[]; scope?: 'project' | 'personal'; currentOnly?: boolean };

export async function readMemorySources(db: Db, input: SourceLookup) {
  const ordinary = await createMemorySliceUseCases(db).readSources(input);
  const found = new Set(ordinary.map(row => row.source));
  const sources = [...new Set(input.sources)].filter(source => !found.has(source));
  if (!sources.length) return ordinary;
  const { principalCode, projectCode, scope } = input;
  const experiences = await createMemoryExperienceUseCases(db).readCitations({ principalCode, projectCode, scope, sources });
  return [...ordinary, ...experiences];
}

export function serverMemoryTurn(db: Db, actor: { principalCode: string; projectCode: string },
  allowPersonal: boolean): ReturnType<typeof createMemoryReadTurnUseCases> {
  return createMemoryReadTurnUseCases(db, async (tx, sources, projectId) => {
    const unit = tx as unknown as Db;
    const current = await readMemorySources(unit, { ...actor, sources, currentOnly: true, ...(allowPersonal ? {} : { scope: 'project' }) });
    const seen = new Set(current.map(item => item.source));
    // A directly opened material may precede its searchable index card.
    for (const source of sources) {
      if (seen.has(source)) continue;
      if (await resolveCurrentProjectMaterialSource(unit, { projectId, sourceCitation: source })) seen.add(source);
    }
    return sources.filter(source => seen.has(source));
  });
}

async function readCurrentMaterial(db: Db, actor: { principalCode: string; projectCode: string },
  source: string, offset?: number, limit?: number) {
  const result = await createProjectMaterialQueryUseCases(db).read({ ...actor, sourceCitation: source, offset, limit });
  if (!result.ok) {
    if (result.error.code === 'material_not_found') return [];
    throw new DomainError(result.error.code, result.error.message);
  }
  const row = result.data;
  if (!row.current || row.status !== 'active' || row.sourceCitation !== source || row.body === null) return [];
  return [{ source, scope: 'project', state: row.state, sourceKind: 'project_material', revision: row.revision,
    version: row.revisionCode, text: row.body, range: row.range, truncated: row.truncated }];
}

export function runMemoryReadTurn(db: Db, actor: { principalCode: string; projectCode: string },
  binding: string, allowPersonal: boolean, input: unknown) {
  const parsed = MemoryReadTurnInput.safeParse(input);
  if (!parsed.success) throw new DomainError('invalid_request', '记忆读取轮次参数无效。');
  return serverMemoryTurn(db, actor, allowPersonal).step({ ...actor, binding, allowPersonal, input: parsed.data }, async (tx, action) => {
    const scopedDb = tx as unknown as Db;
    const memory = createMemorySliceUseCases(scopedDb);
    switch (action.kind) {
      case 'search': {
        // The turn applies its own per-step and cumulative budgets after ranking the sources.
        const { scope, query, alternates, dateFrom, dateTo } = action;
        return memory.search({ ...actor, scope, query, alternates, dateFrom, dateTo, currentOnly: true });
      }
      case 'brief': return memory.brief({ ...actor, scope: action.scope });
      case 'source': {
        const sources = await readMemorySources(scopedDb, { ...actor, scope: action.scope, sources: [action.source], currentOnly: true });
        if (action.scope !== 'project' || !sources.some(row => 'sourceKind' in row && row.sourceKind === 'project_material')) return sources;
        return readCurrentMaterial(scopedDb, actor, action.source, 0, 1600);
      }
      case 'experiences': {
        const { scope, conditions, query } = action;
        return createMemoryExperienceUseCases(scopedDb).search({ ...actor, scope, conditions, query });
      }
      case 'material': return readCurrentMaterial(scopedDb, actor, action.source, action.offset, action.limit);
    }
  });
}
