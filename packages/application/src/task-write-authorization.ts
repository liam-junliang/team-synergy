import { and, asc, eq, inArray } from 'drizzle-orm';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockAggregate } from './aggregate-lock.js';
import { assertProjectAccess } from './project-access.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type TaskWriteScope = { principalId: bigint; projectId: bigint; projectCode: string };
// Keep authorization outside command payloads, idempotency hashes, receipts and audit events.
export type TaskWriteOrigin = 'web' | 'cli' | {
  source: 'mcp';
  authorize: (tx: Tx, scope: TaskWriteScope) => Promise<void>;
};

/** Lock both accounts in a single stable order, before their team and project. */
export async function lockProjectWriteRows(tx: Pick<Db, 'select'>, projectId: bigint, principalId: bigint, assigneeId?: bigint) {
  const { users, projects, teams } = schema;
  const accounts = assigneeId === undefined ? eq(users.id, principalId) : inArray(users.id, [principalId, assigneeId]);
  await tx.select({ id: users.id }).from(users).where(accounts).orderBy(asc(users.id)).for('share');
  const [project] = await tx.select({ teamId: projects.team_id }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) throw new DomainError('project_not_found', '任务项目不存在');
  await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, project.teamId)).for('share');
  await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for('share');
}

/** Acquire project governance locks before the feature and task. Revalidate associations after waiting.
 * Execution writes defer the role check to assertExecutionWrite, alongside Run and device checks. */
export async function lockTaskForWrite(
  tx: Tx,
  task: Pick<typeof schema.tasks.$inferSelect, 'id' | 'code' | 'feature_id'>,
  principalId: bigint,
  input: { access: 'manage' | 'write' | 'execution'; projectId?: bigint; assigneeId?: bigint; origin?: TaskWriteOrigin },
) {
  const { tasks, features } = schema;
  let projectId = input.projectId;
  if (projectId === undefined) {
    const [feature] = await tx.select({ projectId: features.project_id }).from(features).where(eq(features.id, task.feature_id));
    if (!feature) throw new DomainError('feature_not_found', '任务所属功能不存在');
    projectId = feature.projectId;
  }
  await lockAggregate(tx, 'project', projectId, true);
  await lockProjectWriteRows(tx, projectId, principalId, input.assigneeId);
  if (input.access !== 'execution') await assertProjectAccess(tx, projectId, principalId, input.access);
  if (input.assigneeId !== undefined) await assertProjectAccess(tx, projectId, input.assigneeId, 'write');
  const [feature] = await tx.select({ id: features.id }).from(features)
    .where(and(eq(features.id, task.feature_id), eq(features.project_id, projectId))).for('share');
  if (!feature) throw new DomainError('project_forbidden', '所选功能已不属于当前项目。');
  const [currentTask] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for('update');
  if (!currentTask) throw new DomainError('task_not_found', `任务不存在：${task.code}`);
  await authorizeTaskWrite(tx, input.origin, principalId, projectId, currentTask.feature_id);
  if (currentTask.feature_id !== feature.id) throw new DomainError('project_forbidden', '任务所属功能已变化，请刷新后重试。');
  return { currentTask, projectId };
}

/** After any task or idempotency wait, check the locked task's current project before even returning a receipt. */
export async function authorizeTaskWrite(tx: Tx, origin: TaskWriteOrigin | undefined, principalId: bigint, projectId: bigint, featureId: bigint) {
  if (!origin || origin === 'web' || origin === 'cli') return;
  const { projects, features } = schema;
  const [target] = await tx.select({ code: projects.code }).from(features)
    .innerJoin(projects, eq(projects.id, features.project_id))
    .where(and(eq(features.id, featureId), eq(projects.id, projectId), eq(projects.status, 'active'))).limit(1);
  if (!target) throw new DomainError('connector_object_not_found', '当前连接授权的项目中没有此记录');
  await origin.authorize(tx, { principalId, projectId, projectCode: target.code });
}
