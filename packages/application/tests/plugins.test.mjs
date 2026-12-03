import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { createPluginUseCases, ensurePlatformSkillRelease, normalizeSkillPackage } from '../dist/index.js';
import { addProjectMember, insertProject, insertTeam, insertUser, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);
const hosted = (name, version = '1.0.0') => ({ name, version, targets: [{ host: 'codex' }] });
const virtual = (name, version = '1.0.0') => ({ name, version, source_url: 'https://example.test/skill', targets: [] });
const bytes = Buffer.from('example plugin bytes');
const sha = createHash('sha256').update(bytes).digest('hex');
const reject = (call, code) => assert.rejects(call, error => error.code === code);

async function setup() {
  const db = fixture.db;
  const admin = await insertUser(db, { account: 'plugins.admin', displayName: 'Admin', isSystemAdmin: true });
  const owner = await insertUser(db, { account: 'plugins.owner', displayName: 'Owner' });
  const member = await insertUser(db, { account: 'plugins.member', displayName: 'Member' });
  const reader = await insertUser(db, { account: 'plugins.reader', displayName: 'Reader' });
  const team = await insertTeam(db, { name: 'Plugin testing' });
  const project = await insertProject(db, { name: 'Plugin project', teamId: team.id });
  await db.update(schema.projects).set({ owner_principal_id: owner.id, member_policy: 'private' }).where(eq(schema.projects.id, project.id));
  await addProjectMember(db, { projectId: project.id, principalId: member.id, role: 'member', displayName: 'Member' });
  await addProjectMember(db, { projectId: project.id, principalId: reader.id, role: 'viewer', displayName: 'Reader' });
  return { db, admin, owner, member, reader, project, plugins: createPluginUseCases(db) };
}
function create(plugins, actor, scope_type, kind, release, project_code) {
  return plugins.create({ principalCode: actor.code, input: { scope_type, kind, release, project_code } });
}
function run(plugins, actor, code, action, revision = 1) {
  return plugins.transition({ principalCode: actor.code, code, action, revision });
}
function upload(plugins, actor, code, revision = 1) {
  return plugins.upload({ principalCode: actor.code, code, revision, host: 'codex', filename: 'plugin.zip', bytes });
}
function download(plugins, actor, code, revision = 1) {
  return plugins.download({ principalCode: actor.code, code, revision, host: 'codex' });
}

test('platform catalog excludes drafts, publishes immutable artifacts and withdraws direct and saved delivery', async () => {
  const { db, plugins, admin, member } = await setup();
  await reject(create(plugins, member, 'platform', 'hosted', hosted('Denied')), 'plugin_forbidden');
  const draft = await create(plugins, admin, 'platform', 'hosted', hosted('Platform plugin'));
  const { code } = draft;
  const listing = (actor, scope, includeDrafts) => plugins.list({ principalCode: actor.code, scope, includeDrafts });
  assert.equal((await listing(admin, 'platform')).items.length, 0);
  assert.equal((await listing(member, 'platform', true)).items.length, 0);
  assert.equal((await listing(admin, 'platform', true)).items[0].release.status, 'draft');
  await reject(run(plugins, admin, code, 'publish'), 'plugin_invalid');
  await upload(plugins, admin, code);
  const published = await run(plugins, admin, code, 'publish');
  assert.equal(published.release.targets[0].sha256, sha);
  assert.deepEqual((await download(plugins, member, code)).bytes, bytes);
  await reject(upload(plugins, admin, code), 'plugin_conflict');
  const bookmark = { principalCode: member.code, code, revision: 1 };
  await Promise.all([plugins.save(bookmark), plugins.save(bookmark)]);
  const events = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'agent_plugin.saved'));
  assert.equal(events.length, 1);

  await plugins.revise({ principalCode: admin.code, code, input: hosted('Platform plugin', '1.1.0') });
  assert.equal((await listing(member, 'platform')).items[0].selected_revision, 1);
  await upload(plugins, admin, code, 2);
  await run(plugins, admin, code, 'publish', 2);
  const market = (await listing(member, 'platform')).items[0];
  assert.deepEqual([market.selected_revision, market.saved_revision], [2, 1]);
  const savedItem = (await listing(member, 'personal')).items[0];
  assert.deepEqual([savedItem.selected_revision, savedItem.saved_revision], [1, 1]);
  assert.equal((await plugins.get({ principalCode: member.code, code })).selected_revision, 2);
  assert.equal((await plugins.get({ principalCode: member.code, code, preferSaved: true })).selected_revision, 1);
  await run(plugins, admin, code, 'withdraw', 1);
  await reject(download(plugins, member, code), 'plugin_not_found');
  const stale = (await listing(member, 'personal')).items[0];
  assert.deepEqual([stale.release, stale.kind, stale.selected_revision, stale.saved_revision], [null, null, null, null]);
  const ordinary = await plugins.get({ principalCode: member.code, code });
  assert.deepEqual([ordinary.selected_revision, ordinary.saved, ordinary.saved_revision], [2, true, null]);
  const pinned = await plugins.get({ principalCode: member.code, code, preferSaved: true });
  assert.equal(pinned.release, null);
  assert.deepEqual(pinned.versions, []);
  await plugins.archive({ principalCode: admin.code, code });
  await reject(download(plugins, member, code, 2), 'plugin_not_found');
  assert.equal((await listing(member, 'platform')).items.length, 0);
});

test('project reviewer approves only a frozen submission and access withdrawal protects saved and pending views', async () => {
  const { db, plugins, project, owner, member, reader } = await setup();
  await reject(create(plugins, reader, 'project', 'virtual', virtual('Denied'), project.code), 'project_forbidden');
  const draft = await create(plugins, member, 'project', 'virtual', virtual('Private proposal'), project.code);
  const { code } = draft;
  await reject(plugins.get({ principalCode: reader.code, code }), 'plugin_not_found');
  assert.equal((await run(plugins, member, code, 'submit')).release.status, 'pending');
  const pending = await plugins.get({ principalCode: owner.code, code });
  assert.deepEqual([pending.release.submitted_by_name, pending.release.reviewed_by_name], ['Member', null]);
  await reject(run(plugins, member, code, 'publish'), 'plugin_forbidden');
  const approve = { principalCode: owner.code, code, action: 'publish', revision: 1, reason: 'Team review' };
  const published = await Promise.all([plugins.transition(approve), plugins.transition(approve)]);
  assert.equal(published[0].current_revision, 1);
  assert.deepEqual(published[0], published[1]);
  assert.equal(published[0].release.reviewed_by_name, 'Owner');
  const authored = await plugins.get({ principalCode: member.code, code });
  assert.equal(authored.release.reviewed_by_name, 'Owner');
  const readerDetail = await plugins.get({ principalCode: reader.code, code });
  assert.equal(readerDetail.release.review_reason, null);
  assert.equal('submitted_by_name' in readerDetail.release, false);
  assert.equal('reviewed_by_name' in readerDetail.release, false);
  await plugins.save({ principalCode: reader.code, code, revision: 1 });

  for (const version of ['1.1.0', '1.2.0']) {
    const revision = await plugins.revise({ principalCode: member.code, code, input: virtual('Proposal revision', version) });
    await run(plugins, member, code, 'submit', revision.revision);
  }
  const publicList = await plugins.list({ scope: 'project', projectCode: project.code, principalCode: member.code, publishedOnly: true });
  assert.equal(publicList.items[0].selected_revision, 1);
  assert.equal('submitted_by_name' in publicList.items[0].release, false);
  await run(plugins, owner, code, 'publish', 2);
  await reject(run(plugins, owner, code, 'publish', 3), 'plugin_conflict');
  await run(plugins, owner, code, 'withdraw', 2);
  await reject(run(plugins, owner, code, 'publish', 3), 'plugin_conflict');

  await db.delete(schema.members).where(and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, reader.id)));
  await reject(plugins.get({ principalCode: reader.code, code }), 'plugin_not_found');
  const saved = await plugins.get({ principalCode: reader.code, code, preferSaved: true });
  assert.deepEqual([saved.release, saved.project_code, saved.versions.length], [null, null, 0]);
  assert.deepEqual((await plugins.list({ principalCode: reader.code, scope: 'personal', publishedOnly: true })).items, []);
  await db.delete(schema.members).where(and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, member.id)));
  await reject(plugins.get({ principalCode: member.code, code }), 'plugin_not_found');
});

test('personal project copies own bytes while platform project references are withdrawn with the original release', async () => {
  const { plugins, admin, project, owner, member, reader } = await setup();
  const platform = await create(plugins, admin, 'platform', 'hosted', hosted('Platform'));
  const personal = await create(plugins, member, 'personal', 'hosted', hosted('Private package'));
  await upload(plugins, admin, platform.code);
  await upload(plugins, member, personal.code);
  await run(plugins, admin, platform.code, 'publish');
  await run(plugins, member, personal.code, 'publish');
  await reject(download(plugins, reader, personal.code), 'plugin_not_found');

  async function adopt(origin) {
    const draft = await plugins.create({ principalCode: member.code, input: {
      scope_type: 'project', project_code: project.code, kind: 'hosted', source: { plugin_code: origin.code, revision: 1 },
    } });
    await run(plugins, member, draft.code, 'submit');
    return run(plugins, owner, draft.code, 'publish');
  }
  const reference = await adopt(platform);
  const snapshot = await adopt(personal);
  assert.equal(reference.release.source_plugin_code, platform.code);
  assert.equal(snapshot.release.source_plugin_code, null);
  await run(plugins, admin, platform.code, 'withdraw');
  await plugins.archive({ principalCode: member.code, code: personal.code });
  await reject(download(plugins, reader, reference.code), 'plugin_not_found');
  assert.deepEqual((await download(plugins, reader, snapshot.code)).bytes, bytes);
});

test('bundled Diagram Design import is atomic, creates a platform draft and is idempotent by exact content', async () => {
  const { db, plugins, admin, member } = await setup();
  await ensurePlatformSkillRelease(db, normalizeSkillPackage([{ path: 'SKILL.md', content_base64:
    Buffer.from('---\nname: diagram-design\ndescription: Diagram Design\nmetadata:\n  version: 2.6.192\n---\n').toString('base64') }]));
  const hosts = ['codex', 'dsh', 'claudecode'];
  const release = { name: 'Diagram Design', version: '2.6.192',
    targets: hosts.map(host => ({ host, host_version: 'tested-host-version', verified: true })) };
  const artifacts = hosts.map(host => ({ host, filename: host === 'dsh' ? 'plugin.tgz' : 'plugin.zip', bytes }));
  await reject(plugins.importDiagramDesign({ principalCode: member.code, release, artifacts }), 'plugin_forbidden');
  const input = { principalCode: admin.code, release, artifacts };
  const [first, retry] = await Promise.all([plugins.importDiagramDesign(input), plugins.importDiagramDesign(input)]);
  assert.deepEqual(first, retry);
  const detail = await plugins.get({ principalCode: admin.code, code: first.code });
  assert.equal(detail.skill_code, '0D1AGRAMD351GN000001');
  assert.equal(detail.release.status, 'draft');
  assert.equal(detail.release.targets.length, 3);
  assert.ok(detail.release.targets.every(target => target.verified));
  await reject(plugins.importDiagramDesign({ ...input, release: { ...release, description: 'Different metadata' } }), 'plugin_conflict');
  const codexTarget = result => result.release.targets.find(target => target.host === 'codex');
  const command = { principalCode: admin.code, ...first, ...artifacts[0] };
  assert.equal(codexTarget(await plugins.upload(command)).verified, true);
  const replaced = codexTarget(await plugins.upload({ ...command, bytes: Buffer.from('different plugin bytes') }));
  assert.equal(replaced.verified, false);
  assert.equal(replaced.host_version, 'tested-host-version');
  assert.notEqual(replaced.sha256, sha);
  await reject(plugins.importDiagramDesign(input), 'plugin_conflict');
});

test('catalog paginates after search and host filtering with a stable code order across edits', async () => {
  const { plugins, member, admin } = await setup();
  const first = await create(plugins, member, 'personal', 'virtual', virtual('Match personal'));
  await create(plugins, member, 'personal', 'hosted', { name: 'Match other host', version: '1', targets: [{ host: 'dsh' }] });
  await create(plugins, member, 'personal', 'virtual', virtual('Skip me'));
  const platform = await create(plugins, admin, 'platform', 'virtual', virtual('Match market'));
  await run(plugins, admin, platform.code, 'publish');
  await plugins.save({ principalCode: member.code, ...platform });

  const page = { principalCode: member.code, scope: 'personal', host: 'codex', q: 'match', limit: 1 };
  const expected = [first.code, platform.code].sort();
  const head = await plugins.list(page);
  assert.deepEqual(head.items.map(item => item.code), [expected[0]]);
  assert.equal(head.next_cursor, expected[0]);
  await plugins.revise({ principalCode: member.code, code: first.code, input: virtual('Match personal', '2') });
  const tail = await plugins.list({ ...page, cursor: head.next_cursor });
  assert.deepEqual(tail.items.map(item => item.code), [expected[1]]);
  assert.equal(tail.next_cursor, null);
  await reject(plugins.list({ ...page, cursor: 'bad' }), 'plugin_invalid');
});
