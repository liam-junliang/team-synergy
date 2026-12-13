import { and, asc, eq, sql } from 'drizzle-orm';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockAggregate } from './aggregate-lock.js';
import { assertProjectAccess } from './project-access.js';

export async function reorderProjectItems(
  db: Db, projectId: bigint, principalId: bigint, kind: 'feature' | 'module', codes: string[],
) {
  const table = kind === 'feature' ? schema.features : schema.projectModules;
  const invalid = () => kind === 'feature'
    ? new DomainError('feature_order_invalid', '请按顺序提交当前项目的全部功能，编码不能重复。')
    : new DomainError('module_order_invalid', '请按顺序提交当前项目的全部功能模块，编码不能重复。');

  await db.transaction(async tx => {
    await lockAggregate(tx, 'project', projectId, true);
    // Lock by immutable ID, independently of how two managers drag the same items.
    const rows = await tx.select({ code: table.code }).from(table)
      .where(eq(table.project_id, projectId)).orderBy(asc(table.id)).for('no key update');
    await assertProjectAccess(tx, projectId, principalId, 'manage');
    const requested = new Set(codes);
    if (requested.size !== codes.length || rows.length !== codes.length || rows.some(row => !requested.has(row.code))) {
      throw invalid();
    }
    if (!codes.length) return;

    // A concurrent insert can commit while SELECT FOR UPDATE is waiting. Count again in the write snapshot.
    const updated = await tx.update(table).set({
      sort_order: sql`(requested.position - 1)::integer`,
      ...(kind === 'module' ? { updated_at: new Date().toISOString() } : {}),
    }).from(sql`unnest(${sql.param(codes)}::text[]) with ordinality as requested(code, position)`)
      .where(and(
        eq(table.project_id, projectId),
        eq(table.code, sql`requested.code`),
        sql`(select count(*) from ${table} where project_id = ${projectId}) = ${codes.length}`,
      ));
    if (updated.rowCount !== codes.length) throw invalid();
  });
}
