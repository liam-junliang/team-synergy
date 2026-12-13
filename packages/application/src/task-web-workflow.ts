import type { Db } from '@team-synergy/persistence';
import { inspectTaskWebExecution, loadTaskInspection } from './task-web-execution.js';
import { inspectTaskWebDelivery } from './task-web-delivery.js';

/** A task update must never mix a previous execution snapshot with newer delivery permissions. */
export function readTaskWebWorkflow(db: Db, taskCode: string, principalCode: string, connectorProject?: string) {
  return db.transaction(async tx => {
    const scope = await loadTaskInspection(tx, taskCode, principalCode, connectorProject);
    const execution = await inspectTaskWebExecution(tx, scope);
    const delivery = await inspectTaskWebDelivery(tx, scope);
    return { status: execution.status, base_snapshot: execution.base_snapshot, execution, delivery };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
