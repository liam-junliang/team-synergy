import { createMemoryReadTurnUseCases, createMemorySliceUseCases, createProjectMaterialQueryUseCases } from '@team-synergy/application';
import { MemoryReadTurnInput } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';

export function runMemoryReadTurn(db: Db, actor: { principalCode: string; projectCode: string },
  binding: string, allowPersonal: boolean, input: unknown) {
  const parsed = MemoryReadTurnInput.safeParse(input);
  if (!parsed.success) throw new DomainError('invalid_request', '记忆读取轮次参数无效。');
  return createMemoryReadTurnUseCases(db).step({ ...actor, binding, allowPersonal, input: parsed.data }, async (tx, action) => {
    const scopedDb = tx as unknown as Db;
    const memory = createMemorySliceUseCases(scopedDb);
    switch (action.kind) {
      case 'search': {
        // The turn applies its own per-step and cumulative budgets after ranking the sources.
        const { scope, query, alternates, dateFrom, dateTo } = action;
        return memory.search({ ...actor, scope, query, alternates, dateFrom, dateTo });
      }
      case 'brief': return memory.brief({ ...actor, scope: action.scope });
      case 'source': return memory.readSources({ ...actor, scope: action.scope, sources: [action.source] });
      case 'material': {
        const result = await createProjectMaterialQueryUseCases(scopedDb).read({ ...actor,
          sourceCitation: action.source, offset: action.offset, limit: action.limit });
        if (!result.ok) {
          if (result.error.code === 'material_not_found') return [];
          throw new DomainError(result.error.code, result.error.message);
        }
        const row = result.data;
        if (!row.current || row.status !== 'active' || row.sourceCitation !== action.source || row.body === null) return [];
        return [{ source: row.sourceCitation, scope: 'project', state: row.state, sourceKind: 'project_material',
          revision: row.revision, version: row.revisionCode, text: row.body, range: row.range, truncated: row.truncated }];
      }
    }
  });
}
