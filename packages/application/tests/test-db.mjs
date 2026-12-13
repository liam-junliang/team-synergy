import { after, before, beforeEach } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { closeDb, openDb, schema } from '@team-synergy/persistence';
import { assertDisposableTestDatabase, assertOwnedTestDatabase, requireTestContext } from '../../../scripts/test-database-guard.mjs';

const DEFAULT_TEST_DATABASE_URL = requireTestContext().databaseUrl;
assertDisposableTestDatabase(DEFAULT_TEST_DATABASE_URL);

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

async function ensureTestDatabase(databaseUrl) {
  assertDisposableTestDatabase(databaseUrl);
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await assertOwnedTestDatabase(client);
  } finally {
    await client.end();
  }
}

async function truncateAllTables(db) {
  await assertOwnedTestDatabase(db.$client);
  const result = await db.execute(sql`
    select tablename
    from pg_tables
    where schemaname = 'public' and tablename <> '__drizzle_migrations'
    order by tablename
  `);
  const tableNames = result.rows.map((row) => row.tablename);
  if (tableNames.length === 0) {
    return;
  }
  const tableList = tableNames.map(quoteIdentifier).join(', ');
  await db.execute(sql.raw(`TRUNCATE TABLE ${tableList} CASCADE`));
}

// A separate connection observes the real lock graph, even with a single application pool client.
export async function waitForBlockedQuery(holder, blockerPid, settled) {
  const deadline = Date.now() + 5000;
  while (!settled()) {
    const { rows } = await holder.query(
      'select pid from pg_locks where not granted and coalesce($1::int, pg_backend_pid()) = any(pg_blocking_pids(pid)) limit 1',
      [blockerPid]);
    if (rows.length) return rows[0].pid;
    if (Date.now() >= deadline) throw new Error('The second operation never reached the transaction barrier');
    await delay(10);
  }
}

// Hold the first real transaction until the second has finished or PostgreSQL confirms it is waiting.
async function overlapTransactions(databaseUrl, prepare, invoke, beforeCommit) {
  const holder = new Client({ connectionString: databaseUrl });
  await holder.connect();
  let pending;
  try {
    await holder.query('begin');
    await prepare(holder);
    let done = false;
    pending = invoke().finally(() => { done = true; });
    const blocked = await waitForBlockedQuery(holder, null, () => done);
    await beforeCommit?.(holder, blocked);
    await holder.query('commit');
    return await pending;
  } finally {
    await holder.end();
    await pending;
  }
}

export function useTestDb(metaUrl) {
  const here = path.dirname(fileURLToPath(metaUrl));
  const migrationsFolder = path.resolve(here, '../../persistence/drizzle');
  const databaseUrl = process.env.TSP_TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
  assertDisposableTestDatabase(databaseUrl);
  let db;

  before(async () => {
    await ensureTestDatabase(databaseUrl);
    db = await openDb({ databaseUrl, migrationsFolder });
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  after(async () => {
    if (db) {
      await closeDb(db);
    }
  });

  return {
    overlap: overlapTransactions.bind(null, databaseUrl),
    get db() {
      if (!db) {
        throw new Error('test database is not ready');
      }
      return db;
    },
    databaseUrl,
    migrationsFolder,
  };
}

export async function insertTeam(db, { legacyCode = null, name, createdAt = 't0' }) {
  const [team] = await db.insert(schema.teams).values({
    ...(legacyCode ? { legacy_code: legacyCode } : {}),
    name,
    created_at: createdAt,
  }).returning();
  return team;
}

export async function insertUser(db, {
  legacyCode = null,
  account,
  displayName,
  status = 'active',
  isSystemAdmin = false,
  passwordHash = null,
  mustChangePassword = false,
  passwordExpiresAt = null,
  bindTokenHash = null,
  bindTokenExpiresAt = null,
  createdAt = 't0',
}) {
  const [user] = await db.insert(schema.users).values({
    ...(legacyCode ? { legacy_code: legacyCode } : {}),
    account,
    display_name: displayName,
    status,
    is_system_admin: isSystemAdmin,
    password_hash: passwordHash,
    must_change_password: mustChangePassword,
    password_expires_at: passwordExpiresAt,
    bind_token_hash: bindTokenHash,
    bind_token_expires_at: bindTokenExpiresAt,
    created_at: createdAt,
  }).returning();
  return user;
}

export async function addTeamMember(db, {
  teamId,
  principalId,
  role,
  displayName,
  createdAt = 't0',
}) {
  await db.insert(schema.teamMembers).values({
    team_id: teamId,
    principal_id: principalId,
    role,
    display_name: displayName,
    created_at: createdAt,
  });
}

export async function insertProject(db, {
  legacyCode = null,
  teamId,
  name,
  currentSnapshot = 0,
  createdAt = '2026-01-01T00:00:00.000Z',
}) {
  const [project] = await db.insert(schema.projects).values({
    ...(legacyCode ? { legacy_code: legacyCode } : {}),
    team_id: teamId,
    name,
    current_snapshot: currentSnapshot,
    created_at: createdAt,
  }).returning();
  return project;
}

export async function addProjectMember(db, {
  principalId,
  projectId,
  role,
  displayName,
  createdAt = 't0',
}) {
  await db.insert(schema.members).values({
    principal_id: principalId,
    project_id: projectId,
    role,
    display_name: displayName,
    created_at: createdAt,
  });
}

export async function insertFeature(db, {
  legacyCode = null,
  projectId,
  moduleId = null,
  milestoneId = null,
  title,
  goal = null,
  status = 'active',
}) {
  const [feature] = await db.insert(schema.features).values({
    ...(legacyCode ? { legacy_code: legacyCode } : {}),
    project_id: projectId,
    module_id: moduleId,
    milestone_id: milestoneId,
    title,
    goal,
    status,
  }).returning();
  return feature;
}

export async function insertRequirement(db, {
  legacyCode = null,
  featureId = null,
  moduleId = null,
  documentId = null,
  title,
  currentRevision = 1,
  state = 'confirmed',
  ownerPrincipalId,
}) {
  const [requirement] = await db.insert(schema.requirements).values({
    ...(legacyCode ? { legacy_code: legacyCode } : {}),
    feature_id: featureId,
    module_id: moduleId,
    document_id: documentId,
    title,
    current_revision: currentRevision,
    state,
    owner_principal_id: ownerPrincipalId,
  }).returning();
  return requirement;
}

export async function insertTask(db, {
  legacyCode = null,
  featureId,
  requirementId = null,
  defectId = null,
  title,
  brief = '',
  profile,
  source = 'requirement',
  status = 'draft',
  assigneePrincipalId = null,
  acceptance,
  validationSeams = null,
  scope = null,
  baseSnapshot = 0,
  createdAt = '2026-01-01T00:00:00.000Z',
}) {
  const [task] = await db.insert(schema.tasks).values({
    ...(legacyCode ? { legacy_code: legacyCode } : {}),
    feature_id: featureId,
    requirement_id: requirementId,
    defect_id: defectId,
    title,
    brief,
    profile,
    source,
    status,
    assignee_principal_id: assigneePrincipalId,
    acceptance: JSON.stringify(acceptance),
    validation_seams: validationSeams ? JSON.stringify(validationSeams) : null,
    scope: scope ? JSON.stringify(scope) : null,
    base_snapshot: baseSnapshot,
    created_at: createdAt,
  }).returning();
  return task;
}

export async function insertRequirementDocument(db, {
  legacyCode = null,
  projectId,
  moduleId = null,
  moduleKey,
  title,
  currentRevision = 1,
  state = 'active',
  ownerPrincipalId,
  createdAt = 't0',
  updatedAt = createdAt,
}) {
  const [document] = await db.insert(schema.requirementDocuments).values({
    ...(legacyCode ? { legacy_code: legacyCode } : {}),
    project_id: projectId,
    module_id: moduleId,
    module_key: moduleKey,
    title,
    current_revision: currentRevision,
    state,
    owner_principal_id: ownerPrincipalId,
    created_at: createdAt,
    updated_at: updatedAt,
  }).returning();
  return document;
}

export async function seedWorkspaceProject(db, {
  teamLegacyCode = 'TEAM-LEGACY',
  teamName = 'Workspace Team',
  projectLegacyCode = 'PROJECT-LEGACY',
  projectName = 'Workspace Project',
  users,
}) {
  const team = await insertTeam(db, { legacyCode: teamLegacyCode, name: teamName });
  const project = await insertProject(db, { legacyCode: projectLegacyCode, teamId: team.id, name: projectName });
  const principals = {};
  for (const userSpec of users) {
    const user = await insertUser(db, {
      legacyCode: userSpec.legacyCode ?? null,
      account: userSpec.account,
      displayName: userSpec.displayName,
      status: userSpec.status ?? 'active',
      isSystemAdmin: userSpec.isSystemAdmin ?? false,
      passwordHash: userSpec.passwordHash ?? null,
      mustChangePassword: userSpec.mustChangePassword ?? false,
      passwordExpiresAt: userSpec.passwordExpiresAt ?? null,
      bindTokenHash: userSpec.bindTokenHash ?? null,
      bindTokenExpiresAt: userSpec.bindTokenExpiresAt ?? null,
      createdAt: userSpec.createdAt ?? 't0',
    });
    await addTeamMember(db, {
      teamId: team.id,
      principalId: user.id,
      role: userSpec.teamRole ?? 'member',
      displayName: user.display_name,
      createdAt: userSpec.createdAt ?? 't0',
    });
    await addProjectMember(db, {
      projectId: project.id,
      principalId: user.id,
      role: userSpec.projectRole ?? 'member',
      displayName: user.display_name,
      createdAt: userSpec.createdAt ?? 't0',
    });
    principals[userSpec.key] = user;
  }
  return { team, project, users: principals };
}
