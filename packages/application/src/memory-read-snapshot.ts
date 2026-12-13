import { sql, type SQL } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { lockAggregate } from './aggregate-lock.js';
import type { AccessDb } from './project-access.js';

export const memoryReadSnapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

/** A nested savepoint inherits the outer snapshot. Ask PostgreSQL during the
 * identity lookup so callers cannot opt out of a lock with a request flag.
 * In a read-only snapshot the account, membership and evidence share one
 * version. Holding user locks while visiting other projects would deadlock
 * with governance writers that acquire the project lock before the user. */
export async function memoryProjectScope(tx: AccessDb, filter: SQL | undefined, shared: boolean) {
  if (!filter) return undefined;
  const [project] = await tx.select({ id: schema.projects.id,
    snapshot: sql<boolean>`current_setting('transaction_read_only') = 'on'
      and current_setting('transaction_isolation') = 'repeatable read'`,
  }).from(schema.projects).where(filter).limit(1);
  if (!project) return undefined;
  const snapshot = shared && project.snapshot;
  if (!snapshot) await lockAggregate(tx, 'project', project.id, shared);
  return { id: project.id, snapshot };
}
