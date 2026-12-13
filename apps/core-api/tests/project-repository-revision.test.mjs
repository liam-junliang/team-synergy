import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildServer } from '../dist/server.js';
import { closeTestDb, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb, publicCode } from './test-db.mjs';

async function setup(t) {
  const db = await openTestDb();
  const app = await buildServer({ db, logger: false });
  t.after(async () => { await app.close(); await closeTestDb(db); });
  const created_at = '2026-01-01T00:00:00.000Z';
  const team = await insertTeam(db, { code: publicCode(1), name: 'Team', created_at });
  const project = await insertProject(db, { code: publicCode(2), team_id: team.id, name: 'App', created_at });
  const owner = publicCode(3), viewer = publicCode(4);
  for (const [code, role] of [[owner, 'owner'], [viewer, 'viewer']]) {
    const user = await insertUser(db, { code, account: role, display_name: role, status: 'active', created_at });
    await insertProjectMember(db, { project_id: project.id, principal_id: user.id, display_name: role, role, created_at });
  }
  const request = (method, url, payload, actor = owner) => app.inject({ method, url, payload, headers: { 'x-principal-code': actor } });
  const collection = '/projects/' + project.code + '/repositories';
  const created = await request('POST', collection, { name: 'App', remote_url: 'git@example.invalid:team/app.git', purpose: 'App code' });
  assert.equal(created.json().ok, true, created.body);
  const original = created.json().data;
  const patch = (body, actor) => request('PATCH', '/repositories/' + original.repository_code, body, actor);
  const list = async () => (await request('GET', collection)).json().data;
  return { original, patch, list, viewer };
}

test('repository PATCH rejects stale edits and lifecycle actions with 409, while preserving legacy partial updates', async t => {
  const { original, patch, list, viewer } = await setup(t);
  const version = { expected_updated_at: original.updated_at };
  const archived = await patch({ ...version, status: 'archived' });
  assert.equal(archived.statusCode, 200, archived.body);
  const current = archived.json().data;
  assert.notEqual(current.updated_at, original.updated_at);
  for (const changes of [{ name: 'Stale', remote_url: 'git@example.invalid:team/web.git', purpose: null }, { status: 'active' }]) {
    const stale = await patch({ ...version, ...changes });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'repository_revision_conflict');
  }
  const denied = await patch({ ...version, name: 'Denied' }, viewer);
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(denied.json().error.code, 'project_repository_forbidden');
  assert.deepEqual(await list(), [current]);
  const edited = await patch({ purpose: null, name: 'Renamed' });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.deepEqual(edited.json().data, { ...current, name: 'Renamed', purpose: null, updated_at: edited.json().data.updated_at });
  const restored = await patch({ status: 'active', expected_updated_at: edited.json().data.updated_at });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().data.status, 'active');
  assert.deepEqual(await list(), [restored.json().data]);
});

test('invalid expected_updated_at values cannot silently disable the repository version check', async t => {
  const { original, patch, list } = await setup(t);
  for (const expected_updated_at of [null, '', '  ', 0, false, [original.updated_at], {}]) {
    const rejected = await patch({ expected_updated_at, status: 'archived' });
    assert.equal(rejected.statusCode, 422, rejected.body);
    assert.equal(rejected.json().error.code, 'repository_revision_invalid');
  }
  assert.deepEqual(await list(), [original]);
});
