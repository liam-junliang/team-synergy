import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { createSkillsUseCases, ensurePlatformSkillRelease, hashToken, normalizeSkillPackage } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { registerAuthMiddleware } from '../dist/auth.js';
import { registerAgentRoutes } from '../dist/routes/agents.js';
import { registerAgentSkillRoutes } from '../dist/routes/agent-skills.js';
import { closeTestDb, openTestDb, insertUser, insertTeam, insertProject, insertProjectMember } from './test-db.mjs';

const file = (path, text) => ({ path, content_base64: Buffer.from(text).toString('base64') });
const markdown = (name, version) => '---\nname: ' + name + '\ndescription: Version ' + version + '\nmetadata:\n  version: ' + version + '.0.0\n---\n仅按需返回正文 ' + version;
const files = (name, version = 1) => [file('SKILL.md', markdown(name, version)), file('scripts/extra.js', 'PRIVATE_SCRIPT_BODY')];
const data = result => {
  const value = typeof result.json === 'function' ? result.json() : result;
  assert.equal(value.ok, true, JSON.stringify(value.error));
  return value.data;
};
function status(response, expected, code) {
  assert.equal(response.statusCode, expected, response.body);
  if (code) assert.equal(response.json().error.code, code);
}
async function fixture(t) {
  const db = await openTestDb();
  const app = Fastify();
  registerAuthMiddleware(app, db);
  registerAgentRoutes(app, db);
  registerAgentSkillRoutes(app, db);
  t.after(async () => { await app.close(); await closeTestDb(db); });
  const created_at = new Date().toISOString();
  async function user(name) {
    const row = await insertUser(db, { account: name, display_name: name, created_at });
    await db.insert(schema.devices).values({ principal_id: row.id, device_name: 'CLI', credential_hash: hashToken(name), created_at });
    return row;
  }
  const alice = await user('alice'), bob = await user('bob');
  const team = await insertTeam(db, { owner_principal_id: alice.id, created_by: alice.id, name: 'Personal', created_at });
  const project = (name, owner = alice, group = team) => insertProject(db, { name, member_policy: 'private',
    owner_principal_id: owner.id, created_by: owner.id, team_id: group.id, created_at });
  const call = (method, url, payload, token = 'alice') => app.inject({ method, url, payload,
    headers: token ? { authorization: 'Bearer ' + token } : {} });
  const { agent } = data(await call('POST', '/agents', { display_name: '轻舟', skills: ['public-label'] }));
  const path = '/agents/' + agent.agent_code;
  const bind = async (project, enabled = true) => data(await call('PUT', '/projects/' + project.code + path + '/binding', { enabled }));
  const url = (project, skill) => path + '/skills' + (skill ? '/' + skill : '') + (project ? '?project=' + project.code : '');
  const get = (project, skill) => call('GET', url(project, skill));
  const save = (project, base_revision, skills, remove_unavailable) => call('PUT', url(project), { base_revision, skills, remove_unavailable });
  const runtime = async project => data(await call('GET', path + '/runtime' + (project ? '?project=' + project.code : '')));
  const library = createSkillsUseCases(db);
  async function published(scope, name, principalCode = alice.code, scope_type = 'project') {
    const { code } = data(await library.createSkill({ principalCode, input: { scope_type, scope_code: scope.code, files: files(name) } }));
    data(await library.publishSkill({ principalCode, code, revision: 1 }));
    return { code, revision: 1 };
  }
  return { db, app, alice, bob, library, team, project, call, path, bind, url, get, save, runtime, published, created_at };
}

test('platform equipment stays private, pins an exact version and only serves SKILL.md to the current owner', async t => {
  const { db, call, path, get, save, runtime } = await fixture(t);
  const release = async version => ensurePlatformSkillRelease(db, normalizeSkillPackage(files('reverse-project-docs', version)));
  const { skill_code: code } = await release(1);
  const first = await get();
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(data(first).available[0].project_code, null);
  assert.deepEqual(data(first).equipped, []);
  status(await get(null, code), 404, 'agent_skill_not_found');
  status(await call('GET', path + '/skills', undefined, 'bob'), 404);
  status(await call('GET', path + '/skills', undefined, null), 401);
  status(await call('PUT', path + '/skills', { base_revision: 1, skills: [] }, 'bob'), 404);
  const pin = { code, revision: 1 };
  status(await save(null, 1, [pin, pin]), 400, 'invalid_request');
  status(await save(null, 1, [{ ...pin, project_code: null }]), 400);
  status(await save(null, 1, [{ ...pin, revision: 2 }]), 403, 'agent_skill_unavailable');
  const saved = data(await save(null, 1, [pin]));
  assert.equal(saved.revision, 2);
  assert.deepEqual(saved.equipped, saved.available);
  assert.equal(data(await save(null, 2, [pin])).revision, 2);
  status(await save(null, 1, []), 409, 'agent_revision_conflict');
  status(await call('PATCH', path, { base_revision: 1, persona: 'Stale' }), 409);
  await release(2);
  const profile = await runtime();
  assert.deepEqual(profile.skills, ['public-label']);
  assert.deepEqual(profile.equipped_skills, saved.equipped);
  assert.doesNotMatch(JSON.stringify(profile), /content|按需返回正文|PRIVATE_SCRIPT_BODY|content_base64/);
  assert.doesNotMatch((await call('GET', '/agents')).body, /reverse-project-docs|equipped_skills|按需返回正文/);
  const read = await get(null, code);
  assert.equal(read.headers['cache-control'], 'no-store');
  assert.deepEqual(data(read), { ...saved.equipped[0], content: markdown('reverse-project-docs', 1) });
  assert.doesNotMatch(read.body, /PRIVATE_SCRIPT_BODY|extra\.js|content_base64/);
  status(await call('GET', path + '/skills/' + code + '?revision=2'), 400);
  status(await call('GET', path + '/skills/' + code, undefined, 'bob'), 404);
  const derived = data(await call('POST', '/agents/sessions/derive', { handle: profile.handle }));
  assert.notEqual((await call('GET', path + '/skills/' + code, undefined, derived.session_token)).statusCode, 200);
  data(await call('PATCH', path, { revoked: true }));
  status(await get(null, code), 404, 'agent_not_found');
});

test('project equipment requires a binding, hides drafts and preserves other projects on replacement', async t => {
  const { alice, project, published, library, bind, get, save, runtime, call, path } = await fixture(t);
  const a = await project('A'), b = await project('B');
  const first = await published(a, 'first'), second = await published(b, 'second');
  const actor = { principalCode: alice.code, code: first.code };
  data(await library.reviseSkill({ ...actor, input: { base_revision: 1, change_summary: 'Draft', files: files('draft', 2) } }));
  assert.deepEqual(data(await get(a)).available, []);
  status(await save(a, 1, [first]), 403);
  await bind(a);
  await bind(b);
  const available = data(await get(a)).available;
  assert.deepEqual(available, [{ ...first, scope_type: 'project', name: 'first', description: 'Version 1', project_code: a.code }]);
  status(await save(a, 1, [{ ...first, revision: 2 }]), 403);
  status(await save(a, 1, [second]), 403);
  assert.equal(data(await save(a, 1, [first])).revision, 2);
  assert.equal(data(await save(b, 2, [second])).revision, 3);
  assert.deepEqual((await runtime(a)).equipped_skills, available);
  assert.deepEqual((await runtime()).equipped_skills, []);
  assert.deepEqual(data(await get()).equipped, []);
  status(await get(null, first.code), 404);
  status(await get(b, first.code), 404);
  assert.equal(data(await get(a, first.code)).content, markdown('first', 1));
  await bind(a, false);
  assert.deepEqual((await runtime(a)).equipped_skills, []);
  status(await get(a, first.code), 404);
  status(await save(a, 3, []), 403, 'agent_skill_unavailable');
  status(await save(a, 3, [], true), 403, 'agent_skill_unavailable');
  assert.equal(data(await save(b, 3, [])).revision, 4);
  await bind(a);
  assert.deepEqual(data(await get(a)).equipped, available);
  data(await library.archiveSkill({ ...actor, archived: true }));
  assert.deepEqual((await runtime(a)).equipped_skills, []);
  status(await get(a, first.code), 404);
  status(await save(a, 4, [first]), 403);
  assert.doesNotMatch((await call('GET', path + '/history')).body, /first|second|equipped_skills/);
});

test('shared team skills follow current project membership, installation status and version grants on every read', async t => {
  const { db, alice, bob, project, library, bind, get, save, runtime, published, created_at } = await fixture(t);
  const foreign = await insertTeam(db, { name: 'Source', owner_principal_id: bob.id, created_by: bob.id, created_at });
  const target = await project('Shared', bob, foreign);
  await insertProjectMember(db, { project_id: target.id, principal_id: alice.id, role: 'viewer', display_name: alice.display_name, created_at });
  const pin = await published(foreign, 'shared', bob.code, 'team');
  const actor = { principalCode: bob.code, code: pin.code };
  data(await library.reviseSkill({ ...actor, input: { base_revision: 1, change_summary: 'v2', files: files('shared', 2) } }));
  data(await library.publishSkill({ ...actor, revision: 2 }));
  const access = data(await library.shareSkill({ ...actor, input: { target_type: 'project', target_code: target.code,
    revisions: [1], allow_external: true } }));
  const install = async (base_generation, enabled) => data(await library.installSkill({ ...actor, projectCode: target.code,
    input: { base_generation, enabled, revision: 1, alias: 'shared' } }));
  await bind(target);
  assert.deepEqual(data(await get(target)).available, []);
  await install(0, true);
  assert.deepEqual(data(await get(target)).available, [{ ...pin, scope_type: 'team', project_code: target.code, name: 'shared', description: 'Version 1' }]);
  status(await save(target, 1, [{ ...pin, revision: 2 }]), 403);
  data(await save(target, 1, [pin]));
  assert.equal(data(await get(target, pin.code)).content, markdown('shared', 1));
  await install(1, false);
  status(await get(target, pin.code), 404);
  assert.deepEqual((await runtime(target)).equipped_skills, []);
  await install(2, true);
  assert.equal((await runtime(target)).equipped_skills.length, 1);
  data(await library.revokeShare({ ...actor, shareCode: access.shares[0].code }));
  assert.deepEqual(data(await get(target)).equipped, []);
  assert.deepEqual((await runtime(target)).equipped_skills, []);
  status(await get(target, pin.code), 404);
  assert.equal(data(await save(null, 2, [], true)).revision, 3, 'only an inaccessible pin changed');
  assert.equal(data(await save(null, 3, [], true)).revision, 3, 'repeating cleanup is a no-op');
  data(await library.shareSkill({ ...actor, input: { target_type: 'project', target_code: target.code, revisions: [1], allow_external: true } }));
  assert.deepEqual(data(await get(target)).equipped, [], 'renewing the grant cannot restore an explicitly removed pin');
  await db.delete(schema.members).where(eq(schema.members.project_id, target.id));
  status(await get(target), 403, 'project_forbidden');
  status(await get(target, pin.code), 403, 'project_forbidden');
});

test('a stale project form cannot silently save global choices after the Agent is unshared', async t => {
  const { db, bind, project, published, get, save } = await fixture(t);
  const target = await project('Original');
  const local = await published(target, 'original');
  const release = await ensurePlatformSkillRelease(db, normalizeSkillPackage(files('reverse-project-docs')));
  const global = { code: release.skill_code, revision: release.revision };
  await bind(target);
  const initial = data(await save(target, 1, [global, local]));
  await bind(target, false);
  const hidden = data(await get(target));
  assert.deepEqual(hidden.equipped, [initial.equipped[0]], 'GET keeps the global fallback');
  status(await save(target, initial.revision, []), 403, 'agent_skill_unavailable');
  status(await save(target, initial.revision, [], true), 403, 'agent_skill_unavailable');
  assert.deepEqual(data(await get(target)), hidden);
  await bind(target);
  assert.deepEqual(data(await get(target)).equipped, initial.equipped);
});

test('explicit cleanup frees exhausted slots and preserves all other accessible projects without disclosing them', async t => {
  const { db, alice, bob, library, bind, get, save, call, path, project, published, created_at } = await fixture(t);
  const team = await insertTeam(db, { name: 'External', owner_principal_id: bob.id, created_by: bob.id, created_at });
  const lost = await project('Former access', bob, team);
  await insertProjectMember(db, { project_id: lost.id, principal_id: alice.id, role: 'viewer', display_name: alice.display_name, created_at });
  const old = await db.insert(schema.skills).values(Array.from({ length: 61 }, () => ({
    scope_type: 'project', scope_id: lost.id, owner_principal_id: bob.id,
    current_revision: 1, created_at, updated_at: created_at,
  }))).returning();
  const pack = JSON.stringify(normalizeSkillPackage(files('private-external')));
  await db.insert(schema.skillRevisions).values(old.map(row => ({
    skill_id: row.id, revision: 1, package_json: pack, change_summary: 'Initial version',
    created_by: bob.id, created_at, published_at: created_at,
  })));
  await bind(lost);
  assert.equal(data(await save(lost, 1, old.map(row => ({ code: row.code, revision: 1 })))).revision, 2);
  await db.delete(schema.members).where(eq(schema.members.project_id, lost.id));
  const unbound = await project('No longer shared'), visible = await project('Keep');
  const removed = await published(unbound, 'removed'), keep = await published(visible, 'keep'), retired = await published(visible, 'retired');
  await bind(unbound);
  data(await save(unbound, 2, [removed]));
  await bind(unbound, false);
  await bind(visible);
  data(await save(visible, 3, [keep, retired]));
  data(await library.archiveSkill({ principalCode: alice.code, code: retired.code, archived: true }));
  const release = await ensurePlatformSkillRelease(db, normalizeSkillPackage(files('reverse-project-docs')));
  const global = { code: release.skill_code, revision: release.revision };
  const stored = async () => {
    const [agent] = await db.select({ pins: schema.registeredAgents.equipped_skills_json }).from(schema.registeredAgents);
    return agent.pins;
  };
  assert.deepEqual(data(await get()).equipped, []);
  const failed = await save(null, 4, [global]);
  status(failed, 400, 'agent_skill_limit');
  status(await save(null, 4, [global], false), 400, 'agent_skill_limit');
  status(await save(null, 4, [global], 'true'), 400, 'invalid_request');
  status(await save(null, 3, [global], true), 409, 'agent_revision_conflict');
  status(await call('PUT', path + '/skills', { base_revision: 4, skills: [global], remove_unavailable: true }, 'bob'), 404);
  assert.equal((await stored()).length, 64, 'no side effects without a valid confirmed save');

  const success = await save(null, 4, [global], true);
  assert.equal(data(success).revision, 5);
  assert.equal(data(success).equipped.length, 1);
  assert.deepEqual(await stored(), [{ ...keep, project_code: visible.code }, { ...global, project_code: null }]);
  for (const value of [lost.code, old[0].code, removed.code, visible.code, keep.code, retired.code, 'private-external']) {
    assert.equal((failed.body + success.body).includes(value), false, 'private project metadata never leaves its scope');
  }
  assert.equal(data(await save(null, 5, [global], true)).revision, 5);
  assert.deepEqual(data(await get(visible)).equipped.map(row => row.code), [keep.code, global.code]);
});
