import { sql } from 'drizzle-orm';
import type { AccessDb } from './project-access.js';

// Serialize on each conversation so a revision reaching it through two linked tasks is delivered once.
export async function upsertUpstreamDrift(db: AccessDb, projectId: bigint, requirement: { id: bigint; code: string; current_revision: number }) {
  const affected = await db.execute<{ id: string }>(sql`
    with linked as (
      select task_id from task_requirements where requirement_id = ${requirement.id}
      union select id from tasks where requirement_id = ${requirement.id}
    ), affected as (
      select task_id from linked union select d.task_id from task_dependencies d join linked l on l.task_id = d.depends_on_task_id
    )
    select t.id from a2a_threads t join affected a on a.task_id = t.task_id
    where t.visibility = 'public' and t.project_id = ${projectId}
    and exists (select 1 from a2a_tasks d where d.thread_id = t.id and d.a2a_state in ('submitted','working','input-required'))
    order by t.id for update of t`);
  for (const thread of affected.rows) {
    const key = 'upstream_drift:' + requirement.code + ':' + requirement.current_revision;
    const content = 'Upstream Drift · ' + requirement.code + ' · r' + requirement.current_revision;
    const inserted = await db.execute(sql`insert into a2a_messages (thread_id, kind, content, protocol_meta, idempotency_key)
      select ${thread.id}, 'system_event', ${content}, 'upstream_drift', ${key}
      where not exists (select 1 from a2a_messages where thread_id = ${thread.id} and idempotency_key = ${key})
      returning id`);
    if (!inserted.rowCount) continue;
    await db.execute(sql`update a2a_tasks set unread_by_target = true, updated_at = now() where thread_id = ${thread.id}
      and a2a_state in ('submitted','working','input-required') and gate_status in ('approved','not_required')`);
    await db.execute(sql`update a2a_threads set updated_at = now() where id = ${thread.id}`);
  }
}
