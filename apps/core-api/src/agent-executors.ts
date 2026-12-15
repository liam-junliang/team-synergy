import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { visibleProjectIds } from '@team-synergy/application';
import { AGENT_ONLINE_HEARTBEAT_TTL_MS, AgentExecutorHarnessSchema,
  type AgentExecutorSummary, type DeriveAgentSessionInput } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import type { AgentTx } from './agent-identity.js';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';

const { agentExecutors: executors, agentDerivedSessions: sessions, projectAgentBindings: bindings,
  projects, devices, deviceSessions, a2aThreads: threads } = schema;

// The caller holds the agent row throughout a derive. A restarted listener fences off
// only its own previous session, leaving manual clients and other projects untouched.
export async function rotateExecutorSession(tx: AgentTx, agentId: bigint, deviceId: bigint, input: DeriveAgentSessionInput) {
  if (!input.background_instance) return;
  if (!input.scope || input.scope.read_only) throw new DomainError('access_denied', '后台执行器需要明确的项目和分身');
  const [binding] = await tx.select({ id: executors.id }).from(executors)
    .innerJoin(projects, eq(projects.id, executors.project_id))
    .where(and(eq(executors.agent_id, agentId), eq(executors.device_id, deviceId),
      eq(projects.code, input.scope.project_code), eq(executors.instance_id, input.background_instance),
      eq(executors.harness_kind, AgentExecutorHarnessSchema.parse(input.harness_kind)), isNull(executors.revoked_at)));
  if (!binding) throw new DomainError('access_denied', '请先为此项目和分身绑定当前设备上的执行器');
  await tx.update(sessions).set({ revoked_at: new Date() })
    .where(and(eq(sessions.executor_id, binding.id), isNull(sessions.revoked_at)));
  return binding.id;
}

// A general Agent heartbeat (or a poll) cannot make a stale listener routable.
// One live session per executor is enforced by uq_derived_active_executor.
export async function executorAssignments(db: Db | AgentTx, agentIds: bigint[]) {
  if (!agentIds.length) return [];
  const rows = await db.select({
    agentId: executors.agent_id, ownerId: executors.principal_id, projectId: executors.project_id, shared: bindings.enabled,
    sessionId: sessions.id, sessionCode: sessions.code, scope: sessions.managed_scope,
    changed: executors.updated_at, code: executors.code, project: projects.code, harness: executors.harness_kind,
    role: executors.role, paused: executors.paused, device: devices.device_name,
    status: sessions.wake_status, last: sessions.wake_reported_at,
    // A daemon restart rotates the session, not its verified reply history.
    replied: sql`(select max(s.last_auto_reply_at) from agent_derived_sessions s
      where s.executor_id = ${executors.id} and s.last_auto_reply_at is not null)`.mapWith(sessions.last_auto_reply_at),
    online: sql<boolean>`coalesce(${bindings.enabled} and ${projects.status} = 'active'
      and ${devices.revoked_at} is null and ${deviceSessions.revoked_at} is null
      and (${deviceSessions.expires_at} is null or ${deviceSessions.expires_at}::timestamptz > clock_timestamp())
      and ${sessions.expires_at} > clock_timestamp()
      and ${sessions.wake_status} in ('listening', 'responding')
      and ${sessions.wake_reported_at} > clock_timestamp() - ${AGENT_ONLINE_HEARTBEAT_TTL_MS} * interval '1 millisecond', false)`,
  }).from(executors)
    .innerJoin(projects, eq(projects.id, executors.project_id))
    .innerJoin(devices, eq(devices.id, executors.device_id))
    .leftJoin(bindings, and(eq(bindings.agent_id, executors.agent_id), eq(bindings.project_id, executors.project_id)))
    .leftJoin(sessions, and(eq(sessions.executor_id, executors.id), isNull(sessions.revoked_at)))
    .leftJoin(deviceSessions, eq(deviceSessions.id, sessions.device_session_id))
    .where(and(inArray(executors.agent_id, agentIds), isNull(executors.revoked_at))).orderBy(asc(executors.id));

  // Selection is shared by the fleet, heartbeat, claim and final reply. Pausing the
  // primary stops the whole route. Only an offline preferred host permits failover.
  const group = (row: typeof rows[number]) => row.agentId + '/' + row.projectId;
  const primaries = new Map(rows.filter(row => row.role !== 'backup').map(row => [group(row), row]));
  const backups = new Map<string, typeof rows[number]>();
  for (const row of rows) {
    if (row.role === 'backup' && !row.paused && row.online && !backups.has(group(row))) backups.set(group(row), row);
  }
  return rows.map(row => {
    const main = primaries.get(group(row));
    const selected = main && !main.paused && (main.online ? main : main.role === 'preferred' && backups.get(group(row)));
    const summary: AgentExecutorSummary = {
      executor_code: row.code, project_code: row.project, harness_kind: row.harness, role: row.role, paused: row.paused,
      device_name: row.device || 'CLI', online: row.online, state: row.paused ? 'paused' : selected === row ? 'ready' : 'standby',
      status: row.status, last_heartbeat_at: row.last?.toISOString() ?? null, last_auto_reply_at: row.replied?.toISOString() ?? null,
    };
    return { agentId: row.agentId, ownerId: row.ownerId, projectId: row.projectId, sessionId: row.sessionId, sessionCode: row.sessionCode,
      canFinishLease: main && !main.paused && !row.paused && (main === row || main.role === 'preferred') &&
        (row.status === 'listening' || row.status === 'responding'),
      hasPrimary: !!main && row.shared, privateChat: row.scope?.private_chat === true,
      changed: main && main.changed > row.changed ? main.changed : row.changed, summary };
  });
}

export async function executorHeartbeat(tx: AgentTx, agentId: bigint, grant: RemoteMcpGrant) {
  if (!grant.backgroundExecutor) return;
  const assignment = (await executorAssignments(tx, [agentId])).find(row => row.sessionCode === grant.connectionCode);
  if (!assignment) throw new DomainError('unauthorized', '后台执行器已解绑');
  return { executor_state: assignment.summary.state, executor_role: assignment.summary.role };
}

type Assignments = Awaited<ReturnType<typeof executorAssignments>>;

async function privateProjectFor(tx: AgentTx, routes: Assignments, current?: bigint) {
  const first = routes.find(row => row.hasPrimary);
  if (!first || first.projectId === current) return first?.projectId;
  // The oldest assignment might no longer be an active project for this owner.
  const visible = await visibleProjectIds(tx, first.ownerId);
  return routes.find(row => row.hasPrimary && visible.includes(row.projectId))?.projectId;
}

// Legacy DSH listeners use the same unflagged poll as interactive clients. Keep eligible
// work unread for its designated listener, even during an outage. History stays accessible.
export async function reservedInboxScope(tx: AgentTx, agentId: bigint, includePrivate: boolean) {
  const routes = await executorAssignments(tx, [agentId]);
  const managed = routes.filter(row => row.hasPrimary && row.summary.role !== 'backup').map(row => row.projectId);
  if (!managed.length) return;
  const privateProject = includePrivate && routes.some(row => row.privateChat) ? await privateProjectFor(tx, routes) : undefined;
  const reservedPrivate = routes.some(row => row.projectId === privateProject && row.privateChat &&
    (row.summary.role !== 'backup' || row.summary.state === 'ready'));
  return or(inArray(threads.project_id, managed), reservedPrivate ? eq(threads.visibility, 'private') : undefined);
}

// Authorize against the thread being delivered, never the project requested by
// an unscoped client. Private threads have no project_id and need one canonical
// route across projects, even while its preferred host is temporarily offline.
export async function automaticRoute(tx: AgentTx, agentId: bigint, grant: RemoteMcpGrant, leaseOwner?: bigint | null) {
  if (!grant.backgroundExecutor) {
    return { predicate: sql`not exists (select 1 from agent_executors e where e.agent_id = ${agentId} and e.released_at is null
      and (${threads.visibility} = 'private' or e.project_id = ${threads.project_id}))`, sessionId: null, changed: null };
  }
  const routes = await executorAssignments(tx, [agentId]);
  // Heartbeat expiry and recovery change selection for new tasks only. A live,
  // revalidated credential can finish its own in-flight lease even if the
  // 90-second heartbeat window elapsed before the three-minute deadline.
  const route = routes.find(row => row.sessionCode === grant.connectionCode &&
    (row.summary.state === 'ready' || (leaseOwner && row.sessionId === leaseOwner && row.canFinishLease)));
  if (!route || !route.sessionId) return { predicate: sql`false`, sessionId: null, changed: null };
  const privateProject = grant.managedScope?.private_chat && await privateProjectFor(tx, routes, route.projectId);
  return { sessionId: route.sessionId, changed: route.changed, predicate: or(eq(threads.project_id, route.projectId),
    grant.managedScope?.private_chat && route.projectId === privateProject ? eq(threads.visibility, 'private') : undefined) ?? sql`false` };
}
