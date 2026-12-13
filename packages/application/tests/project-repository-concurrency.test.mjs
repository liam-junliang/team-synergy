import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { createProjectUseCasesProject } from '../dist/index.js';
import { insertProject, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);
const remote = 'https://example.invalid/team/app.git';
const moved = 'git@example.invalid:team/moved.git';

function data(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

async function setup() {
  const db = fixture.db;
  const { team, project, users: { admin } } = await seedWorkspaceProject(db, { users: [
    { key: 'admin', account: 'admin', displayName: 'Admin', projectRole: 'admin' },
  ] });
  const service = createProjectUseCasesProject(db);
  const create = (remoteUrl = remote) => service.createProjectRepository({
    projectCode: project.code, principalCode: admin.code, name: 'App', remoteUrl, purpose: 'Code', defaultBranch: 'main',
  });
  const update = (item, patch) => service.updateProjectRepository({
    repositoryCode: item.repository_code, principalCode: admin.code, ...patch,
  });
  const queue = (write, change) => fixture.overlap(
    holder => holder.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', ['project:' + project.id]),
    write, async (holder, blocked) => {
      assert.ok(blocked, 'writer should be waiting for the project lock');
      await change(holder);
    });
  const events = () => db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'project.repository_updated'));
  const snapshot = async () => (await db.select().from(schema.projects).where(eq(schema.projects.id, project.id)))[0].current_snapshot;
  return { db, team, project, admin, service, create, update, queue, events, snapshot };
}

test('queued repository edits preserve the committed archive, remote and branch in storage, response and audit', async () => {
  const { project, admin, service, create, update, queue, events, snapshot } = await setup();
  const item = data(await create());
  const result = data(await queue(() => update(item, { name: ' New name ' }), holder => holder.query(
    "update project_repositories set status = 'archived', remote_url = $1, purpose = 'New purpose', default_branch = 'stable' where code = $2",
    [moved, item.repository_code])));
  const expected = { project_code: project.code, repository_code: item.repository_code, name: 'New name',
    status: 'archived', purpose: 'New purpose', remote_url: moved, default_branch: 'stable' };
  assert.deepEqual(result, { ...item, ...expected, updated_at: result.updated_at });
  assert.deepEqual(data(await service.listProjectRepositories(project.code, admin.code)), [result]);
  const [audit] = await events();
  assert.deepEqual(JSON.parse(audit.payload), expected);
  assert.equal(audit.base_snapshot, 1);
  assert.equal(await snapshot(), 2);
  const restored = data(await update(result, { status: 'active', purpose: null, defaultBranch: '  ' }));
  assert.deepEqual(restored, { ...result, status: 'active', purpose: null, default_branch: null, updated_at: restored.updated_at });
});

test('two simultaneous registrations of the same remote commit one repository, snapshot and audit', async () => {
  const { db, create, snapshot } = await setup();
  const results = await Promise.all([create(remote), create(' ' + remote + '// ')]);
  const successes = results.filter(result => result.ok);
  assert.equal(successes.length, 1);
  const winner = successes[0].data;
  const rejected = results.find(result => !result.ok);
  assert.equal(rejected.error.code, 'repository_remote_duplicate');
  assert.equal(rejected.error.details.repository_code, winner.repository_code);
  assert.equal((await db.select().from(schema.projectRepositories)).length, 1);
  const events = await db.select().from(schema.auditEvents);
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'project.repository_created');
  assert.equal(JSON.parse(events[0].payload).repository_code, winner.repository_code);
  assert.equal(await snapshot(), 1);
});

for (const operation of ['create', 'update']) {
  test(`a queued repository ${operation} reports the winning repository when its normalized remote was taken`, async () => {
    const { db, project, admin, create, update, queue, events, snapshot } = await setup();
    const item = data(await create());
    const winner = 'W'.repeat(20);
    const value = ' ' + moved + '/// ';
    const rejected = await queue(() => operation === 'create' ? create(value) : update(item, { remoteUrl: value }),
      holder => holder.query(`insert into project_repositories (code, project_id, name, remote_url, created_by, created_at, updated_at)
        values ($1, $2, 'Winner', $3, $4, 't0', 't0')`, [winner, project.id, moved, admin.id]));
    assert.equal(rejected.error?.code, 'repository_remote_duplicate');
    assert.equal(rejected.error.details.repository_code, winner);
    assert.equal((await db.select().from(schema.projectRepositories)).length, 2);
    assert.equal(await snapshot(), 1);
    assert.deepEqual(await events(), []);
  });
}

test('a queued web edit checks the locked revision before writing or auditing a stale form', async () => {
  const { project, admin, service, create, update, queue, events, snapshot } = await setup();
  const item = data(await create());
  const stale = await queue(() => update(item, { name: 'Stale', status: 'active', remoteUrl: remote, expectedUpdatedAt: item.updated_at }),
    holder => holder.query("update project_repositories set status = 'archived', remote_url = $1, updated_at = 'later' where code = $2",
      [moved, item.repository_code]));
  assert.equal(stale.error?.code, 'repository_revision_conflict');
  assert.deepEqual(data(await service.listProjectRepositories(project.code, admin.code)),
    [{ ...item, status: 'archived', remote_url: moved, updated_at: 'later' }]);
  assert.equal(await snapshot(), 1);
  assert.deepEqual(await events(), []);
  const current = data(await update(item, { expectedUpdatedAt: 'later', purpose: '' }));
  assert.equal(current.purpose, null);
  assert.equal(current.status, 'archived');
  assert.ok(Number.isFinite(Date.parse(current.updated_at)));
});

test('repository revisions strictly advance even when two edits share a millisecond', async t => {
  const { create, update, events } = await setup();
  const initial = data(await create());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(initial.updated_at) });
  const edited = data(await update(initial, { expectedUpdatedAt: initial.updated_at, name: 'Edited' }));
  const archived = data(await update(initial, { expectedUpdatedAt: edited.updated_at, status: 'archived' }));
  assert.ok(edited.updated_at > initial.updated_at && archived.updated_at > edited.updated_at);
  assert.equal((await update(initial, { expectedUpdatedAt: edited.updated_at, status: 'active' })).error?.code, 'repository_revision_conflict');
  assert.equal((await events()).length, 2);
});

test('a repository row wait rechecks current permissions before reporting a revision conflict', async () => {
  const { project, admin, create, update, events, snapshot } = await setup();
  const item = data(await create());
  const denied = await fixture.overlap(
    holder => holder.query('select id from project_repositories where code = $1 for update', [item.repository_code]),
    () => update(item, { name: 'Denied', expectedUpdatedAt: 'stale' }),
    holder => holder.query("update members set role = 'viewer' where principal_id = $1 and project_id = $2", [admin.id, project.id]));
  assert.equal(denied.error?.code, 'project_forbidden');
  assert.equal(await snapshot(), 1);
  assert.deepEqual(await events(), []);
});

test('a repository moved to a different project during a wait cannot be edited under its previous project lock', async () => {
  const { db, team, create, update, queue, events, snapshot } = await setup();
  const item = data(await create());
  const other = await insertProject(db, { name: 'Other', teamId: team.id });
  const denied = await queue(() => update(item, { status: 'archived' }),
    holder => holder.query('update project_repositories set project_id = $1 where code = $2', [other.id, item.repository_code]));
  assert.equal(denied.error?.code, 'repository_not_found');
  assert.equal((await db.select().from(schema.projectRepositories))[0].status, 'active');
  assert.equal(await snapshot(), 1);
  assert.deepEqual(await events(), []);
  assert.equal(data(await create()).remote_url, remote, 'same remote remains valid in another project');
});

test('a project archived during registration gets neither a repository nor an audit', async () => {
  const { db, project, create, queue, snapshot } = await setup();
  const denied = await queue(() => create(),
    holder => holder.query("update projects set status = 'archived' where id = $1", [project.id]));
  assert.equal(denied.error?.code, 'project_archived');
  assert.deepEqual(await db.select().from(schema.projectRepositories), []);
  assert.deepEqual(await db.select().from(schema.auditEvents), []);
  assert.equal(await snapshot(), 0);
});
