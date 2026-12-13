import { and, eq, inArray, isNull } from 'drizzle-orm';
import { accessibleProjects, membershipAccess, teamMembershipRole } from './project-membership.js';
import { schema, type Db } from '@team-synergy/persistence';
import { DomainError } from '@team-synergy/domain';
import type { MemberRole, TeamRole } from '@team-synergy/contracts';

export type AccessDb = Db | Parameters<Parameters<Db['transaction']>[0]>[0];
export type ProjectAccess = { role: MemberRole; source: 'owner' | 'explicit' | 'team'; isExternal: boolean };

/** Unscoped discovery shows active projects. A known project code can read authorized history. */
export async function visibleProjectIds(db: AccessDb, principalId: bigint, projectCode?: string, capability: 'read' | 'write' = 'read') {
  const access = accessibleProjects(db, eq(schema.users.id, principalId), capability);
  const rows = await db.select({ id: schema.projects.id }).from(schema.projects)
    .innerJoin(access, eq(access.projectId, schema.projects.id))
    .where(projectCode ? eq(schema.projects.code, projectCode) : eq(schema.projects.status, 'active'));
  return rows.map(row => row.id);
}

/** Resolve both active-project scopes from the same memberships when an inbox needs both. */
export async function activeProjectScope(db: AccessDb, principalId: bigint) {
  const access = accessibleProjects(db, eq(schema.users.id, principalId));
  const active = db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.status, 'active'));
  const rows = await db.select().from(access).where(inArray(access.projectId, active));
  const visible: bigint[] = [], writable: bigint[] = [];
  for (const row of rows) {
    visible.push(row.projectId);
    if (membershipAccess(row).role !== 'viewer') writable.push(row.projectId);
  }
  return { visible, writable };
}

export function isProjectManager(role: string | undefined): boolean { return role === 'owner' || role === 'admin'; }
export function projectCapabilities(role: string | undefined) {
  const read = ['owner', 'admin', 'member', 'viewer'].includes(role ?? '');
  const manage = isProjectManager(role);
  return { read, write: read && role !== 'viewer', manage, manage_members: manage, manage_admins: role === 'owner', manage_policy: role === 'owner', transfer: role === 'owner', archive: role === 'owner' };
}

export async function resolveTeamRole(db: AccessDb, teamId: bigint, principalId: bigint): Promise<TeamRole | null> {
  const { teams, users, teamMembers } = schema;
  const [row] = await db.select({ ownerId: teams.owner_principal_id, role: teamMembers.role }).from(teams)
    .innerJoin(users, and(eq(users.id, principalId), eq(users.status, 'active'), isNull(users.deleted_at)))
    .leftJoin(teamMembers, and(eq(teamMembers.team_id, teams.id), eq(teamMembers.principal_id, users.id)))
    .where(eq(teams.id, teamId)).limit(1);
  return row ? teamMembershipRole(row.ownerId, principalId, row.role) : null;
}

export async function resolveProjectAccess(db: AccessDb, projectId: bigint, principalId: bigint): Promise<ProjectAccess | null> {
  const access = accessibleProjects(db, eq(schema.users.id, principalId));
  const [row] = await db.select().from(access).where(eq(access.projectId, projectId)).limit(1);
  return row ? membershipAccess(row) : null;
}

/** A compatible member shape for existing object rules, including inherited access. */
export async function effectiveProjectMember(db: AccessDb, projectId: bigint, principalId: bigint) {
  const access = await resolveProjectAccess(db, projectId, principalId);
  if (!access) return undefined;
  return { principal_id: principalId, project_id: projectId, role: access.role, display_name: '', sort_order: 0, created_at: '', access_source: access.source, is_external: access.isExternal };
}

export async function assertProjectAccess(db: AccessDb, projectId: bigint, principalId: bigint, capability: 'read' | 'write' | 'manage' | 'owner' = 'read') {
  const access = await resolveProjectAccess(db, projectId, principalId);
  if (!access || (capability === 'write' && access.role === 'viewer') || (capability === 'manage' && !isProjectManager(access.role)) || (capability === 'owner' && access.role !== 'owner')) {
    throw new DomainError('project_forbidden', '当前项目权限不足');
  }
  if (capability === 'write' || capability === 'manage') {
    const [project] = await db.select({ status: schema.projects.status }).from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
    if (project?.status !== 'active') throw new DomainError('project_archived', '项目已归档，不能修改内容');
  }
  return access;
}
