import type { ExperienceView, MemoryReadTurnInputType } from '@team-synergy/contracts';
import type { Db } from '@team-synergy/persistence';
import { serverMemoryTurn } from './memory-read-turn.js';

/** Called after the HTTP or MCP adapter has authorized this particular write scope. */
export function runExperienceWrite(db: Db, actor: { principalCode: string; projectCode: string },
  binding: string, allowPersonal: boolean, turn: Omit<MemoryReadTurnInputType, 'action'> | undefined,
  operation: 'propose' | 'outcome', scope: 'personal' | 'project', execute: (tx: Db) => Promise<ExperienceView>) {
  if (!turn) return execute(db).then(result => {
    if (!result.recallPaused) return result;
    const { experience, source, revision, scope: recordedScope } = result;
    return { experience, source, revision, scope: recordedScope, recallPaused: true };
  });
  return serverMemoryTurn(db, actor, allowPersonal).write({ ...actor, binding, allowPersonal, input: turn, operation, scope },
    tx => execute(tx as unknown as Db));
}
