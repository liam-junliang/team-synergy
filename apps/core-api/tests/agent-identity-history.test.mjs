import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashToken } from '@team-synergy/application';
import { buildServer } from '../dist/server.js';
import { closeTestDb, openTestDb, insertUser, insertTeam, insertProject, insertProjectMember } from './test-db.mjs';

function data(response, status = 200) {
  assert.equal(response.statusCode, status, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  return response.json().data;
}

async function fixture(t) {
  const db = await openTestDb();
  const app = await buildServer({ db, logger: false });
  t.after(async () => { await app.close(); await closeTestDb(db); });
  const created_at = new Date().toISOString();
  const query = async (sql, args) => (await db.$client.query(sql, args)).rows;
  const owner = await insertUser(db, { account: 'owner', display_name: 'Owner', created_at });
  const admin = await insertUser(db, { account: 'admin', display_name: 'Admin', is_system_admin: true, created_at });
  for (const actor of [owner, admin]) {
    await query('INSERT INTO devices(principal_id, device_name, credential_hash, created_at) VALUES ($1,$2,$3,$4)',
      [actor.id, 'test CLI', hashToken(actor.account), created_at]);
  }
  const call = (method, url, payload, token = 'owner', headers = {}) => app.inject({
    method, url, headers: token ? { authorization: 'Bearer ' + token, ...headers } : {}, ...(payload === undefined ? {} : { payload }),
  });
  const create = async input => data(await call('POST', '/agents', input), 201);
  const profile = { display_name: '砾', persona: '先看数据，再提建议。', agreements: ['涉及发布先确认'], skills: ['design'], portrait: 0 };
  const { agent, inbound_token } = await create({ ...profile, handle: 'stone', endpoint_url: 'https://example.test/private' });
  const base = '/agents/' + agent.agent_code;
  const patch = input => call('PATCH', base, input);
  const runtime = async () => data(await call('GET', base + '/runtime'));
  const history = async () => data(await call('GET', base + '/history')).revisions;
  return { db, owner, admin, created_at, query, call, create, profile, agent, inbound_token, base, patch, runtime, history };
}

test('portrait persists for the owner and can be reset to automatic with revision checks', async t => {
  const f = await fixture(t);
  assert.equal(f.agent.portrait, 0);
  assert.equal((await f.runtime()).portrait, 0);
  assert.equal(data(await f.call('GET', '/agents'))[0].portrait, 0);
  assert.equal((await f.create({ display_name: '默认' })).agent.portrait, null);
  for (const portrait of [-1, 8, 1.5, '1']) {
    assert.equal((await f.patch({ portrait, base_revision: 1 })).statusCode, 400);
    assert.equal((await f.call('POST', '/agents', { display_name: '无效', portrait })).statusCode, 400);
  }
  assert.equal((await f.patch({ portrait: null })).statusCode, 400);
  assert.equal((await f.patch({ portrait: 2 })).statusCode, 400);
  assert.deepEqual(await f.history(), []);
  const race = await Promise.all([f.patch({ portrait: 3, base_revision: 1 }), f.patch({ portrait: 1, base_revision: 1 })]);
  assert.deepEqual(race.map(res => res.statusCode).sort(), [200, 409]);
  const winner = data(race.find(res => res.statusCode === 200)).portrait;
  assert.equal((await f.runtime()).portrait, winner);
  assert.equal((await f.runtime()).revision, 2);
  const [first] = await f.history();
  assert.ok(Date.parse(first.archived_at));
  assert.deepEqual(first, { ...f.profile, revision: 1, archived_at: first.archived_at });
  data(await f.patch({ ...f.profile, portrait: winner, base_revision: 2 }));
  assert.equal((await f.runtime()).revision, 2);
  assert.equal(data(await f.patch({ portrait: null, base_revision: 2 })).portrait, null);
  assert.equal((await f.runtime()).revision, 3);
  assert.deepEqual((await f.history()).map(row => row.portrait), [winner, 0]);
});

test('new portraits survive revision history and wake session retention is an independent owner preference', async t => {
  const f = await fixture(t);
  assert.equal(f.agent.wake_session_mode, 'ephemeral');
  assert.equal((await f.runtime()).wake_session_mode, 'ephemeral');
  for (const wake_session_mode of ['permanent', true, null]) {
    assert.equal((await f.patch({ wake_session_mode })).statusCode, 400);
    assert.equal((await f.call('POST', '/agents', { display_name: '无效', wake_session_mode })).statusCode, 400);
  }
  const saved = data(await f.patch({ wake_session_mode: 'client', harness_kind: 'antigravity' }));
  assert.equal(saved.harness_kind, 'antigravity');
  assert.equal(saved.wake_session_mode, 'client');
  assert.equal((await f.runtime()).revision, 1);
  assert.equal(data(await f.call('GET', '/agents'))[0].wake_session_mode, 'client');
  assert.equal((await f.call('PATCH', f.base, { wake_session_mode: 'ephemeral' }, 'admin')).statusCode, 404);
  assert.equal((await f.runtime()).wake_session_mode, 'client');
  for (const portrait of [4, 5, 6, 7]) {
    const current = await f.runtime();
    assert.equal(data(await f.patch({ portrait, base_revision: current.revision })).portrait, portrait);
  }
  assert.equal((await f.runtime()).portrait, null, 'legacy CLI must still be able to load this identity');
  const modern = data(await f.call('GET', f.base + '/runtime', undefined, 'owner', { 'x-tsp-portrait-count': '8' }));
  assert.equal(modern.portrait, 7);
  assert.equal(modern.wake_session_mode, 'client');
  assert.equal(data(await f.call('GET', '/agents'))[0].portrait, 7);
  data(await f.patch({ portrait: null, base_revision: 5 }));
  const revisions = await f.history();
  assert.deepEqual(revisions.map(r => r.portrait), [7, 6, 5, 4, 0]);
  assert.ok(revisions.every(r => !('wake_session_mode' in r)));
  assert.equal((await f.runtime()).wake_session_mode, 'client');
  assert.equal(data(await f.patch({ wake_session_mode: 'ephemeral' })).harness_kind, 'antigravity');
  assert.equal((await f.runtime()).wake_session_mode, 'ephemeral');
  const fresh = await f.create({ display_name: '可保留', portrait: 7, wake_session_mode: 'client' });
  assert.equal(fresh.agent.wake_session_mode, 'client');
});

test('the previous profile can be restored or forked without copying consent, equipment or connections', async t => {
  const f = await fixture(t);
  const equipment = [{ code: f.agent.agent_code, revision: 8, project_code: null }];
  await f.query('UPDATE registered_agents SET equipped_skills_json = $1 WHERE code = $2', [JSON.stringify(equipment), f.agent.agent_code]);
  data(await f.patch({ sleep_model_enabled: true, base_revision: 1 }));
  data(await f.patch({ description: '仅更新卡片', harness_kind: 'codex' }));
  assert.deepEqual(await f.history(), []);
  assert.equal((await f.runtime()).revision, 2);
  const fresh = { display_name: '砾二', persona: '新设定', agreements: [], skills: ['writing'], portrait: 2 };
  data(await f.patch({ ...fresh, base_revision: 2 }));
  const [{ revision, archived_at, ...saved }] = await f.history();
  assert.equal(revision, 2);
  assert.ok(Date.parse(archived_at));
  assert.deepEqual(saved, f.profile);
  const fork = await f.create(saved);
  assert.equal(fork.inbound_token, undefined);
  assert.equal(fork.agent.endpoint_url, null);
  assert.equal(fork.agent.harness_kind, 'custom');
  assert.deepEqual(fork.agent.shared_project_codes, []);
  const other = '/agents/' + fork.agent.agent_code;
  const child = data(await f.call('GET', other + '/runtime'));
  assert.equal(child.revision, 1);
  assert.equal(child.persona, saved.persona);
  assert.equal(child.sleep_model_enabled, false);
  assert.deepEqual(data(await f.call('GET', other + '/history')).revisions, []);
  data(await f.patch({ ...saved, base_revision: 3 }));
  assert.equal((await f.runtime()).sleep_model_enabled, true);
  assert.equal((await f.runtime()).revision, 4);
  assert.deepEqual((await f.history()).map(row => row.persona), [fresh.persona, saved.persona]);
  const rows = await f.query('SELECT equipped_skills_json FROM registered_agents ORDER BY id');
  assert.deepEqual(rows.map(r => r.equipped_skills_json), [equipment, []]);
});

test('owner-only history stays private after sharing, and the owner may erase it after revocation', async t => {
  const f = await fixture(t);
  const { db, owner, admin, created_at } = f;
  const team = await insertTeam(db, { name: 'Org', created_by: admin.id, owner_principal_id: admin.id, created_at });
  const project = await insertProject(db, { name: 'Shared', member_policy: 'private', team_id: team.id,
    owner_principal_id: admin.id, created_by: admin.id, created_at });
  await insertProjectMember(db, { project_id: project.id, principal_id: owner.id, role: 'member', display_name: owner.display_name, created_at });
  const shared = '/projects/' + project.code;
  data(await f.call('PUT', shared + f.base + '/binding', { enabled: true }));
  data(await f.patch({ display_name: '已更名' }));
  const directory = data(await f.call('GET', shared + '/agents', undefined, 'admin'));
  assert.equal(directory.length, 1);
  assert.doesNotMatch(JSON.stringify(directory), /portrait|persona|agreements|equipped_skills|先看数据|涉及发布|revisions|wake_session_mode/);
  const session = data(await f.call('POST', '/agents/sessions/derive', { handle: f.agent.handle }));
  for (const method of ['GET', 'DELETE']) {
    for (const token of [null, f.inbound_token, session.session_token])
      assert.equal((await f.call(method, f.base + '/history', undefined, token)).statusCode, 401);
    assert.equal((await f.call(method, f.base + '/history', undefined, 'admin')).statusCode, 404);
  }
  await assert.rejects(f.query('UPDATE agent_identity_history SET principal_id = $1', [admin.id]), { code: '23503' });
  assert.equal((await f.history()).length, 1);
  data(await f.patch({ revoked: true }));
  assert.equal((await f.call('GET', f.base + '/history')).statusCode, 404);
  assert.equal(data(await f.call('DELETE', f.base + '/history')).deleted, 1);
  data(await f.patch({ revoked: false }));
  assert.deepEqual(await f.history(), []);
});

test('legacy edits keep the latest twenty revisions and clearing is idempotent and isolated', async t => {
  const f = await fixture(t);
  const other = await f.create({ display_name: '另一位' });
  const sibling = '/agents/' + other.agent.agent_code;
  data(await f.call('PATCH', sibling, { skills: ['planning'] }));
  for (let i = 1; i <= 22; i++) data(await f.patch({ display_name: '版本 ' + i }));
  assert.deepEqual((await f.history()).map(row => row.revision), Array.from({ length: 20 }, (_, i) => 22 - i));
  const current = await f.runtime();
  assert.equal(current.revision, 23);
  assert.equal(data(await f.call('DELETE', f.base + '/history')).deleted, 20);
  assert.equal(data(await f.call('DELETE', f.base + '/history')).deleted, 0);
  assert.deepEqual(await f.history(), []);
  assert.deepEqual(await f.runtime(), current);
  assert.equal(data(await f.call('GET', sibling + '/history')).revisions.length, 1);
});
