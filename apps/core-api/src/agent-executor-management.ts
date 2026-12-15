import { and, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm';
import type { BindAgentExecutorInput, UpdateAgentExecutorInput } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { agentOwner, agentProjectAccess, ownedAgent, resolveAgentDevice, type AgentTx } from './agent-identity.js';
import { executorAssignments } from './agent-executors.js';

const { agentExecutors: executors, agentDerivedSessions: sessions, projects } = schema;
type Executor = typeof executors.$inferSelect;
const missing = () => new DomainError('agent_not_found', '未找到可管理的分身或执行器');
const conflict = (message: string) => new DomainError('agent_executor_conflict', message);

async function summarize(tx: AgentTx, agentId: bigint, code: string) {
  const binding = (await executorAssignments(tx, [agentId])).find(row => row.summary.executor_code === code);
  if (!binding) throw missing();
  return binding.summary;
}

export async function revokeExecutors(tx: AgentTx, where: SQL | undefined) {
  if (!where) return { disconnected: false };
  const now = new Date();
  const removed = await tx.update(executors).set({ revoked_at: now, updated_at: now })
    .where(and(where, isNull(executors.revoked_at))).returning({ id: executors.id });
  if (!removed.length) return { disconnected: false };
  await tx.update(sessions).set({ revoked_at: now })
    .where(and(inArray(sessions.executor_id, removed.map(row => row.id)), isNull(sessions.revoked_at)));
  return { disconnected: true };
}

// Every caller takes the parent Agent lock first, including the empty-group case.
async function assign(tx: AgentTx, agentId: bigint, projectId: bigint, current: Executor | undefined,
  change: UpdateAgentExecutorInput, replace: boolean) {
  if (change.role && current?.role !== change.role) {
    const [main] = await tx.select({ id: executors.id }).from(executors)
      .where(and(eq(executors.agent_id, agentId), eq(executors.project_id, projectId),
        ne(executors.role, 'backup'), isNull(executors.revoked_at)));
    if (change.role === 'backup') {
      if (!main || main.id === current?.id) throw conflict('请先指定主执行器，再添加备用。');
    } else if (main && main.id !== current?.id) {
      if (!replace) throw conflict('已有主执行器，请明确选择替换或添加备用。');
      // Replacing a host never grants it unattended fallback permission.
      await tx.update(executors).set({ role: 'backup', paused: true, updated_at: sql`clock_timestamp()` }).where(eq(executors.id, main.id));
    }
  }
  if (current && ((change.role && current.role !== change.role) ||
    (change.paused !== undefined && current.paused !== change.paused))) {
    await tx.update(executors).set({ ...change, updated_at: sql`clock_timestamp()` }).where(eq(executors.id, current.id));
  }
}

export function registerDeviceExecutor(db: Db, token: string, agentCode: string, input: BindAgentExecutorInput,
  action: 'bind' | 'disconnect') {
  return db.transaction(async tx => {
    const parent = await resolveAgentDevice(tx, token);
    const agent = await ownedAgent(tx, parent.user.id, agentCode, 'update');
    if (!agent) throw missing();
    const [current] = await tx.select({ executor: executors }).from(executors).innerJoin(projects, eq(projects.id, executors.project_id))
      .where(and(eq(executors.agent_id, agent.id), eq(projects.code, input.project_code), eq(executors.device_id, parent.device.id),
        eq(executors.instance_id, input.instance_id), eq(executors.harness_kind, input.harness_kind), isNull(executors.revoked_at)));
    if (action === 'disconnect') return revokeExecutors(tx, current && eq(executors.id, current.executor.id));
    const { project } = await agentProjectAccess(tx, { principalCode: parent.user.code, agentCode,
      projectCode: input.project_code, allowTaskWrite: false }, input.project_code);
    // Configuration updates may use --switch without requesting a role change.
    const role = input.role ?? current?.executor.role ?? 'fixed';
    await assign(tx, agent.id, project.id, current?.executor, { role }, !!input.replace);
    if (current) return summarize(tx, agent.id, current.executor.code);
    const [saved] = await tx.insert(executors).values({
      agent_id: agent.id, principal_id: parent.user.id, project_id: project.id, device_id: parent.device.id,
      instance_id: input.instance_id, harness_kind: input.harness_kind, role, updated_at: sql`clock_timestamp()`,
    }).returning({ code: executors.code });
    if (!saved) throw new Error('Executor was not saved');
    return summarize(tx, agent.id, saved.code);
  });
}

// Releasing automatic routing neither grants project access nor reshares the
// agent. Owners can finish disconnecting even after leaving a project.
export function releaseExecutorManagement(db: Db, principal: string, agentCode: string, projectCode: string) {
  return db.transaction(async tx => {
    const owner = await agentOwner(tx, principal);
    const agent = await ownedAgent(tx, owner.id, agentCode, 'update');
    if (!agent) throw missing();
    const managed = and(eq(executors.agent_id, agent.id), isNull(executors.released_at),
      eq(executors.project_id, tx.select({ id: projects.id }).from(projects).where(eq(projects.code, projectCode))));
    const [active] = await tx.select({ id: executors.id }).from(executors).where(and(managed, isNull(executors.revoked_at))).limit(1);
    if (active) throw conflict('请先断开此项目的全部后台执行器，再恢复客户端自动应答。');
    const result = await tx.update(executors).set({ released_at: new Date() }).where(managed);
    return { released: !!result.rowCount };
  });
}

export function updateOwnerExecutor(db: Db, principal: string, agentCode: string, code: string, change?: UpdateAgentExecutorInput) {
  return db.transaction(async tx => {
    const owner = await agentOwner(tx, principal);
    const agent = await ownedAgent(tx, owner.id, agentCode, 'update');
    if (!agent) throw missing();
    const [row] = await tx.select({ executor: executors, project: projects.code }).from(executors)
      .innerJoin(projects, eq(projects.id, executors.project_id))
      .where(and(eq(executors.agent_id, agent.id), eq(executors.code, code), isNull(executors.revoked_at)));
    if (!change) return revokeExecutors(tx, row && eq(executors.id, row.executor.id));
    if (!row) throw missing();
    await agentProjectAccess(tx, { principalCode: principal, agentCode, projectCode: row.project, allowTaskWrite: false }, row.project);
    await assign(tx, agent.id, row.executor.project_id, row.executor, change, true);
    return summarize(tx, agent.id, code);
  });
}
