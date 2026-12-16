import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { ensurePlatformSkillRelease } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { buildServer } from '../dist/server.js';
import { inspectPluginArchive } from '../dist/plugin-archive-inspection.js';
import { closeTestDb, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb } from './test-db.mjs';

const bundles = new URL('../dist/diagram-design-plugins/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', bundles), 'utf8'));
const archive = (host) => {
  const artifact = manifest.artifacts.find(item => item.host === host);
  return { ...artifact, bytes: readFileSync(new URL(artifact.filename, bundles)) };
};

const fixtures = [];
async function fixture() {
  const db = await openTestDb();
  const users = {};
  const created_at = '2026-12-01T00:00:00Z';
  for (const name of ['sysadmin', 'owner', 'member', 'viewer', 'outside']) {
    const user = await insertUser(db, {
      account: 'plugin.http.' + name, display_name: name, status: 'active', created_at,
    });
    if (name === 'sysadmin') await db.update(schema.users).set({ is_system_admin: true }).where(eq(schema.users.id, user.id));
    const token = 'plugins-http-' + name;
    await db.insert(schema.devices).values({
      principal_id: user.id, device_name: name, credential_hash: createHash('sha256').update(token).digest('hex'), created_at,
    });
    users[name] = { ...user, headers: { authorization: 'Bearer ' + token } };
  }
  const team = await insertTeam(db, { name: 'Plugin team', owner_principal_id: users.owner.id, created_at });
  const project = await insertProject(db, { team_id: team.id, name: 'Plugin project', owner_principal_id: users.owner.id, member_policy: 'private', created_at });
  for (const name of ['member', 'viewer']) {
    await insertProjectMember(db, { project_id: project.id, principal_id: users[name].id, role: name, display_name: name, created_at });
  }
  const app = await buildServer({ db, logger: false });
  fixtures.push({ app, db });
  return { db, app, users, project };
}

afterEach(async () => {
  for (const { app, db } of fixtures.splice(0)) {
    await app.close();
    await closeTestDb(db);
  }
});

function request(c, actor, method, url, payload, extraHeaders = {}) {
  return c.app.inject({ method, url, headers: { ...actor?.headers, ...extraHeaders },
    ...(payload === undefined ? {} : { payload }) });
}

function data(response) {
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().ok, true, response.body);
  return response.json().data;
}

function transition(c, user, plugin, action, reason) {
  return request(c, user, 'POST', `/plugins/${plugin.code}/versions/${plugin.revision}/actions`, { action, reason });
}

function catalog(c, actor, scope, query = '') {
  return request(c, actor, 'GET', '/plugins?scope=' + scope + query);
}

test('recognizes built artifacts for each host and rejects a wrong host or corrupt archive', () => {
  for (const host of ['codex', 'dsh', 'claudecode']) {
    const file = archive(host);
    assert.doesNotThrow(() => inspectPluginArchive(host, file.filename, file.bytes));
  }
  assert.throws(() => inspectPluginArchive('claudecode', 'renamed.zip', archive('codex').bytes), /无效/u);
  assert.throws(() => inspectPluginArchive('dsh', 'truncated.tgz', archive('dsh').bytes.subarray(0, 100)), /无效/u);
});

test('administrator explicitly publishes the bundled three-host Diagram Design release', async () => {
  const c = await fixture();
  const { sysadmin, member } = c.users;
  const seed = JSON.parse(readFileSync(new URL('../dist/platform-skill-release-diagram-design.json', import.meta.url), 'utf8'));
  await ensurePlatformSkillRelease(c.db, seed);
  assert.equal((await request(c, member, 'POST', '/plugins/platform/diagram-design/import')).statusCode, 403);
  const draft = data(await request(c, sysadmin, 'POST', '/plugins/platform/diagram-design/import'));
  assert.deepEqual(data(await request(c, sysadmin, 'POST', '/plugins/platform/diagram-design/import')), draft);
  assert.deepEqual(data(await catalog(c, sysadmin, 'platform')).items, []);
  assert.equal(data(await catalog(c, sysadmin, 'platform', '&management=1')).items[0].release.status, 'draft');
  assert.equal((await request(c, member, 'GET', '/plugins/' + draft.code)).statusCode, 404);
  data(await transition(c, sysadmin, draft, 'publish'));
  assert.equal(data(await catalog(c, member, 'platform', '&host=dsh')).items[0].code, draft.code);
  const detail = data(await request(c, member, 'GET', '/plugins/' + draft.code));
  assert.equal(detail.skill_code, '0D1AGRAMD351GN000001');
  assert.equal(detail.release.targets.length, 3);
  const dshTarget = detail.release.targets.find(target => target.host === 'dsh');
  assert.equal(dshTarget?.verified, true);
  assert.equal(dshTarget.host_version, '0.2.2-rc.5');

  for (const { host } of manifest.artifacts) {
    const file = archive(host);
    const url = `/plugins/${draft.code}/versions/${draft.revision}/targets/${host}/download`;
    const response = await request(c, member, 'GET', url);
    assert.equal(response.statusCode, 200, response.body.slice(0, 500));
    assert.equal(response.headers['x-artifact-sha256'], file.sha256);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.ok(response.rawPayload.equals(file.bytes));
    assert.equal((await request(c, null, 'GET', url, undefined, { 'x-principal-code': member.code })).statusCode, 401);
  }
  data(await request(c, sysadmin, 'POST', `/plugins/${draft.code}/archive`));
  const download = `/plugins/${draft.code}/versions/${draft.revision}/targets/codex/download`;
  assert.equal((await request(c, member, 'GET', download)).statusCode, 404);
});

test('a signed-in member discovers and downloads all three built-in collaboration packages over HTTP', async () => {
  const { app, users } = await fixture();
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const path = '/plugins/platform/team-synergy-collab';
  const { headers } = users.member;
  const directory = new URL('../dist/collab-plugins/', import.meta.url);
  const expected = JSON.parse(readFileSync(new URL('manifest.json', directory), 'utf8'));
  assert.equal((await fetch(base + path)).status, 401);
  const metadata = await fetch(base + path, { headers });
  assert.equal(metadata.status, 200);
  assert.equal(metadata.headers.get('cache-control'), 'private, no-store');
  const { ok, data: { manifest, downloads } } = await metadata.json();
  assert.equal(ok, true);
  assert.deepEqual(manifest, expected);
  assert.deepEqual(Object.keys(downloads).sort(), ['antigravity', 'claudecode', 'codex', 'dsh']);
  for (const artifact of manifest.artifacts) {
    const download = base + downloads[artifact.host];
    assert.equal((await fetch(download)).status, 401);
    const response = await fetch(download, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="${artifact.filename}"`);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-artifact-sha256'), artifact.sha256);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, artifact.size_bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
    assert.deepEqual(bytes, readFileSync(new URL(artifact.filename, directory)));
  }
  assert.equal((await fetch(base + path + '/targets/other/download', { headers })).status, 422);
});

test('a project can publish and retrieve the Antigravity collaboration skill for the correct client', async () => {
  const c = await fixture();
  const { member, owner, viewer } = c.users;
  const host = 'antigravity';
  const directory = new URL('../dist/collab-plugins/', import.meta.url);
  const file = JSON.parse(readFileSync(new URL('manifest.json', directory), 'utf8')).artifacts.find(item => item.host === host);
  const bytes = readFileSync(new URL(file.filename, directory));
  const candidate = data(await request(c, member, 'POST', '/plugins', {
    scope_type: 'project', project_code: c.project.code, kind: 'hosted',
    release: { name: 'Agent collaboration', version: '1.3.0', targets: [{ host }] },
  }));
  const target = `/plugins/${candidate.code}/versions/${candidate.revision}/targets/${host}`;
  data(await request(c, member, 'PUT', target + '/upload', bytes, {
    'content-type': 'application/octet-stream', 'x-plugin-filename': file.filename,
  }));
  data(await transition(c, member, candidate, 'submit'));
  data(await transition(c, owner, candidate, 'publish'));
  const response = await request(c, viewer, 'GET', target + '/download');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.rawPayload, bytes);
});

test('project members submit an uploaded package, and project approval and revocation govern download', async () => {
  const c = await fixture();
  const { owner, member, viewer, outside } = c.users;
  const input = {
    scope_type: 'project', project_code: c.project.code, kind: 'hosted',
    release: { name: 'Project diagrams', version: '1.0', targets: [{ host: 'codex' }] },
  };
  assert.equal((await request(c, viewer, 'POST', '/plugins', input)).statusCode, 403);
  const candidate = data(await request(c, member, 'POST', '/plugins', input));
  const { code, revision } = candidate;
  const file = archive('codex');
  const artifactPath = `/plugins/${code}/versions/${revision}/targets/codex`;
  const headers = { 'content-type': 'application/octet-stream', 'x-plugin-filename': file.filename };
  assert.equal((await request(c, null, 'PUT', artifactPath + '/upload', file.bytes, headers)).statusCode, 401);
  assert.equal((await request(c, member, 'PUT', artifactPath + '/upload', Buffer.from('corrupt'), headers)).statusCode, 422);
  data(await request(c, member, 'PUT', artifactPath + '/upload', file.bytes, headers));
  data(await transition(c, member, candidate, 'submit'));
  assert.equal((await request(c, viewer, 'GET', '/plugins/' + code)).statusCode, 404);
  assert.equal((await transition(c, member, candidate, 'publish')).statusCode, 403);
  data(await transition(c, owner, candidate, 'publish'));
  assert.equal((await request(c, outside, 'GET', artifactPath + '/download')).statusCode, 404);
  assert.equal((await request(c, viewer, 'GET', artifactPath + '/download')).statusCode, 200);
  data(await request(c, viewer, 'PUT', '/plugins/' + code + '/save', { revision }));

  await c.db.delete(schema.members).where(and(eq(schema.members.project_id, c.project.id),
    eq(schema.members.principal_id, viewer.id)));
  assert.equal((await request(c, viewer, 'GET', artifactPath + '/download')).statusCode, 404);
  const saved = data(await catalog(c, viewer, 'personal')).items.find(item => item.code === code);
  assert.equal(saved.release, null);
  assert.equal(saved.saved, true);
  data(await request(c, viewer, 'DELETE', '/plugins/' + code + '/save'));
});

test('personal virtual links are private, and project publication creates a separately scoped snapshot', async () => {
  const c = await fixture();
  const { owner, member, viewer, outside } = c.users;
  const sourceUrl = 'https://example.org/diagram-tool';
  const privateDraft = data(await request(c, member, 'POST', '/plugins', {
    scope_type: 'personal', kind: 'virtual',
    release: { name: 'Private virtual', version: '1', source_url: sourceUrl, targets: [] },
  }));
  data(await transition(c, member, privateDraft, 'publish'));
  assert.equal((await request(c, viewer, 'GET', '/plugins/' + privateDraft.code)).statusCode, 404);
  const projectDraft = data(await request(c, member, 'POST', '/plugins', {
    scope_type: 'project', project_code: c.project.code, kind: 'virtual',
    source: { plugin_code: privateDraft.code, revision: privateDraft.revision },
  }));
  data(await transition(c, member, projectDraft, 'submit'));
  data(await transition(c, owner, projectDraft, 'publish'));

  assert.equal((await request(c, outside, 'GET', '/plugins/' + projectDraft.code)).statusCode, 404);
  assert.equal(data(await request(c, viewer, 'GET', '/plugins/' + projectDraft.code)).release.source_url, sourceUrl);
  data(await request(c, member, 'POST', `/plugins/${privateDraft.code}/archive`));
  assert.equal(data(await request(c, viewer, 'GET', '/plugins/' + projectDraft.code)).release.source_url, sourceUrl);
  assert.deepEqual(data(await catalog(c, member, 'platform')).items, []);
});
