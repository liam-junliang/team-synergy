import { and, eq, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import type { MemberRole, TeamRole } from '@team-synergy/contracts';
import type { AccessDb, ProjectAccess } from './project-access.js';

const { projects, users, members, teamMembers } = schema;

/** Use the same membership snapshot for discovery, authorization and display. */
export function accessibleProjects(db: AccessDb, identity: SQL, capability: 'read' | 'write' = 'read') {
  const write = capability === 'write';
  return db.select({
    projectId: projects.id,
    actorId: sql<bigint>`${users.id}`.mapWith(users.id).as('actor_id'),
    ownerId: projects.owner_principal_id,
    policy: projects.member_policy,
    explicitRole: members.role,
    teamMemberId: teamMembers.principal_id,
  }).from(projects)
    .innerJoin(users, and(identity, eq(users.status, 'active'), isNull(users.deleted_at)))
    .leftJoin(members, and(eq(members.project_id, projects.id), eq(members.principal_id, users.id)))
    .leftJoin(teamMembers, and(eq(teamMembers.team_id, projects.team_id), eq(teamMembers.principal_id, users.id)))
    .where(and(write ? eq(projects.status, 'active') : undefined, or(
      eq(projects.owner_principal_id, users.id),
      write ? ne(members.role, 'viewer') : isNotNull(members.principal_id),
      and(isNotNull(teamMembers.principal_id), isNull(members.principal_id),
        write ? eq(projects.member_policy, 'team_write') : ne(projects.member_policy, 'private')),
    ))).as('access');
}

// The owner may also have a membership. An explicit role overrides inherited team access.
export function membershipAccess(row: {
  actorId: bigint; ownerId: bigint | null; policy: string; explicitRole: MemberRole | null; teamMemberId: bigint | null;
}): ProjectAccess {
  const isExternal = row.teamMemberId === null;
  if (row.actorId === row.ownerId) return { role: 'owner', source: 'owner', isExternal };
  if (row.explicitRole) {
    const role = row.explicitRole === 'owner' && row.ownerId !== null ? 'admin' : row.explicitRole;
    return { role, source: role === 'owner' ? 'owner' : 'explicit', isExternal };
  }
  return { role: row.policy === 'team_write' ? 'member' : 'viewer', source: 'team', isExternal };
}

export function teamMembershipRole(ownerId: bigint | null, principalId: bigint, role: TeamRole | null): TeamRole | null {
  if (ownerId === principalId) return 'owner';
  return role === 'owner' && ownerId !== null ? 'admin' : role;
}

// The UNION also de-duplicates people with more than one source of access.
export const projectRosterIds = sql`
  select ${projects.owner_principal_id} as principal_id
  union select m.principal_id from ${members} m where m.project_id = ${projects.id}
  union select tm.principal_id from ${teamMembers} tm
    where tm.team_id = ${projects.team_id} and ${projects.member_policy} <> 'private'
`;
