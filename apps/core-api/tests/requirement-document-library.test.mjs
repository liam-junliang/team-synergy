import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { buildServer } from '../dist/server.js';
import { closeTestDb, insertProject, insertProjectMember, insertProjectModule, insertTeam, insertUser, openTestDb, publicCode } from './test-db.mjs';

const fixtures = [];
async function fixture() {
  const db = await openTestDb();
  const app = await buildServer({ db, logger: false });
  fixtures.push({ db, app });
  const created_at = '2026-10-16T00:00:00Z';
  const team = await insertTeam(db, { name: 'Document library team', created_at });
  const project = await insertProject(db, { team_id: team.id, name: 'Document library project', current_snapshot: 1, created_at });
  const module = await insertProjectModule(db, { project_id: project.id, name: 'AUTH', created_at, updated_at: created_at });
  const users = [];
  for (const [index, role] of ['owner', 'member', 'outsider'].entries()) {
    const user = await insertUser(db, { code: publicCode(index + 1), account: `library.${role}`, display_name: role, status: 'active', created_at });
    const token = `library-${role}-token`;
    await db.insert(schema.devices).values({ principal_id: user.id, device_name: role, credential_hash: createHash('sha256').update(token).digest('hex'), created_at });
    if (role !== 'outsider') await insertProjectMember(db, { project_id: project.id, principal_id: user.id, role, display_name: role, created_at });
    users.push({ ...user, headers: { authorization: `Bearer ${token}` } });
  }
  const [owner, member, outsider] = users;
  const root = `/projects/${project.code}`;
  const request = async (method, url, user = owner, payload) => {
    const response = await app.inject({ method, url, headers: user.headers, ...(payload ? { payload } : {}) });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().ok, true, response.body);
    return response.json().data;
  };
  const createRequirement = (user = owner, title = 'Sign-in requirements') => request('POST', `${root}/requirement-documents`, user,
    { module_code: module.code, title, summary: 'Initial summary', content: '# Sign-in\n\nFirst body', keywords: ['authentication'] });
  return { db, app, team, project, module, owner, member, outsider, root, request, createRequirement, created_at };
}

afterEach(async () => { for (const { db, app } of fixtures.splice(0)) { await app.close(); await closeTestDb(db); } });

test('a specific document revision returns one read-only body and leaves the unscoped history response intact', async t => {
  const { db, app, project, owner, member, outsider, createRequirement, created_at } = await fixture();
  const { document_code } = await createRequirement();
  const [document] = await db.select().from(schema.requirementDocuments).where(eq(schema.requirementDocuments.code, document_code));
  const rows = Array.from({ length: 49 }, (_, index) => {
    const number = index + 2;
    return { document_id: document.id, revision: number, summary: 'Summary ' + number,
      content: '# Release ' + number + '\n\n' + 'Body'.repeat(4096), change_summary: 'Change ' + number,
      keywords: JSON.stringify(['v' + number]), created_by: number === 7 ? member.id : owner.id, created_at };
  });
  await db.insert(schema.requirementDocumentRevisions).values(rows);
  await db.update(schema.requirementDocuments).set({ current_revision: 50 }).where(eq(schema.requirementDocuments.id, document.id));
  const read = (query, user = owner) => app.inject({ method: 'GET', headers: user.headers,
    url: `/requirement-documents/${document_code}?${query}` });
  const scoped = 'project=' + project.code;
  const latest = await read(scoped);
  const pinned = await read(scoped + '&revision=7');
  const bytes = response => response.rawPayload.byteLength;
  t.diagnostic(`50 revision HTTP JSON bytes: full=${bytes(latest)}, selected=${bytes(pinned)}`);
  const head = latest.json().data;
  assert.equal(head.revisions.length, 50);
  assert.equal(head.can_edit, true);
  assert.equal(head.selected_revision, undefined);
  assert.equal(head.content, rows.at(-1).content);
  assert.equal(pinned.statusCode, 200);
  const selected = pinned.json().data;
  assert.equal(selected.selected_revision, 7);
  assert.equal(selected.current_revision, 50);
  assert.equal(selected.can_edit, false);
  assert.equal(selected.content, rows[5].content);
  assert.equal(selected.summary, 'Summary 7');
  assert.deepEqual(selected.keywords, ['v7']);
  assert.equal(selected.change_summary, 'Change 7');
  assert.deepEqual(selected.outline, [{ level: 1, title: 'Release 7', anchor: 'release-7' }]);
  assert.deepEqual(selected.revisions, [head.revisions.find(row => row.revision === 7)]);
  assert.equal(selected.revisions[0].created_by_user_code, member.code);
  assert.doesNotMatch(pinned.body, /Release 50|First body/);
  assert.ok(bytes(pinned) < bytes(latest) / 20);
  const denied = await read('revision=7', outsider);
  assert.equal(denied.statusCode, 403);
  assert.doesNotMatch(denied.body, /Release 7/);
  for (const [query, expected] of [['project=' + owner.code + '&revision=7', 'requirement_document_not_found'],
    ['revision=51', 'requirement_document_revision_not_found']]) {
    const response = await read(query);
    assert.equal(response.statusCode, 404, response.body);
    assert.equal(response.json().error.code, expected);
    assert.doesNotMatch(response.body, /Release|First body/);
  }
});

test('document revision query rejects ambiguous, duplicate, non-integer and out-of-range requests', async () => {
  const { app, owner, createRequirement } = await fixture();
  const { document_code } = await createRequirement();
  for (const query of ['revision', 'revision=', 'revision=0', 'revision=01', 'revision=1.0', 'revision=-1', 'revision=1e0',
    'revision=2147483648', 'revision=1%20', 'revision=1&revision=1', 'revision=2&revision=1', 'revision=1,2']) {
    const response = await app.inject({ method: 'GET', url: `/requirement-documents/${document_code}?${query}`, headers: owner.headers });
    assert.equal(response.statusCode, 422, query);
    assert.equal(response.json().error.code, 'validation_failed');
    assert.doesNotMatch(response.body, /First body/);
  }
});

test('requirement library projections share source identity, current content and immutable revisions after original API edits', async () => {
  const { db, root, project, owner, member, request, createRequirement } = await fixture();
  const created = await createRequirement();
  const sourceUrl = `/requirement-documents/${created.document_code}`;
  const libraryUrl = `/handoff-documents/${created.document_code}`;
  const before = await request('GET', sourceUrl);
  const library = await request('GET', `${root}/handoff`, member);
  const folder = library.folders.find(item => item.system_role === 'requirements');
  assert.equal(folder.name, '需求文档');
  assert.equal(folder.parent_folder_code, library.folders.find(item => item.system_role === 'root').folder_code);
  assert.equal(folder.can_edit, false);
  assert.equal(folder.status, 'active');
  assert.equal(library.folders.filter(item => item.system_role === 'requirements').length, 1);
  assert.equal(library.folders.filter(item => item.system_role === 'standards').length, 1);
  assert.equal(library.documents.length, 1);
  const summary = library.documents[0];
  assert.equal(summary.document_code, created.document_code);
  assert.equal(summary.source_kind, 'requirement');
  assert.equal(summary.folder_code, folder.folder_code);
  assert.equal(summary.kind, 'doc');
  assert.equal(summary.current_revision, 1);
  assert.equal(summary.can_edit, false);
  assert.equal(summary.source_can_edit, false);
  assert.equal('content' in summary, false, 'Library listings must not expose full document bodies');

  const revised = await request('PATCH', sourceUrl, owner, { title: 'Revised sign-in', summary: 'Second summary',
    content: '# Revised heading\n\nSearchable-Body-Token', keywords: ['revision-keyword'], change_summary: 'Clarify acceptance' });
  assert.equal(revised.document_code, created.document_code);
  assert.equal(revised.current_revision, 2);
  const source = await request('GET', sourceUrl);
  const projection = await request('GET', libraryUrl);
  assert.equal(projection.document_code, source.document_code);
  assert.equal(projection.project_code, project.code);
  assert.equal(projection.folder_code, folder.folder_code);
  assert.equal(projection.current_revision, source.current_revision);
  assert.equal(projection.content, source.content);
  assert.equal(projection.summary, source.summary);
  assert.equal(projection.title, source.title);
  assert.equal(projection.can_edit, false);
  assert.equal(projection.source_can_edit, true);
  assert.deepEqual(projection.outline, source.outline);
  assert.deepEqual(projection.linked_requirements, source.linked_requirements);
  assert.deepEqual(projection.revisions, source.revisions);
  assert.deepEqual(source.revisions.map(revision => revision.title), ['Revised sign-in', 'Sign-in requirements']);
  const original = await request('GET', sourceUrl + '?revision=1');
  assert.equal(original.revisions[0].title, 'Sign-in requirements');
  assert.equal(original.content, before.content);
  assert.deepEqual(source.revisions.map(item => item.revision), [2, 1]);
  assert.deepEqual(source.revisions[1], before.revisions[0], 'The original revision must retain its code and full content');
  assert.notEqual(source.revisions[0].revision_code, source.revisions[1].revision_code);
  for (const query of ['Revised sign-in', 'Second summary', 'Searchable-Body-Token', 'revision-keyword']) {
    const found = await request('GET', `${root}/handoff?q=${encodeURIComponent(query)}`);
    assert.deepEqual(found.documents.map(item => [item.document_code, item.current_revision, item.source_kind]), [[created.document_code, 2, 'requirement']]);
  }
  const obsolete = await request('GET', `${root}/handoff?q=${encodeURIComponent('First body')}`);
  assert.equal(obsolete.documents.length, 0, 'Search uses current requirement content, not superseded revisions');
  const ordinaryCopies = await db.select().from(schema.projectDocuments).where(eq(schema.projectDocuments.project_id, project.id));
  assert.equal(ordinaryCopies.length, 0, 'A library projection must not create a second project-document body');
  const repeated = await request('GET', `${root}/handoff`);
  assert.equal(repeated.folders.find(item => item.system_role === 'requirements').folder_code, folder.folder_code);
});

test('older requirement documents do not claim the current title is an unknown historical title', async () => {
  const { db, request, createRequirement, owner, created_at } = await fixture();
  const created = await createRequirement();
  const [document] = await db.select().from(schema.requirementDocuments).where(eq(schema.requirementDocuments.code, created.document_code));
  await db.insert(schema.requirementDocumentRevisions).values([2, 3].map(revision => ({
    document_id: document.id, revision, summary: 'Summary', content: 'Body ' + revision, change_summary: 'Update', created_by: owner.id, created_at,
  })));
  await db.update(schema.requirementDocuments).set({ title: 'Current name', current_revision: 3 }).where(eq(schema.requirementDocuments.id, document.id));
  const source = await request('GET', '/requirement-documents/' + created.document_code);
  assert.deepEqual(source.revisions.map(row => row.title), ['Current name', undefined, 'Sign-in requirements']);
  const library = await request('GET', '/handoff-documents/' + created.document_code);
  assert.deepEqual(library.revisions.map(row => [row.title, row.historical_title_unknown]),
    [['Current name', undefined], ['Current name', true], ['Sign-in requirements', undefined]]);
});

test('PATCH rejects invalid or stale document bases without writing a new revision or creating a module', async () => {
  const { app, request, owner, createRequirement } = await fixture();
  const { document_code } = await createRequirement();
  const url = '/requirement-documents/' + document_code;
  const patch = { title: 'Edited', summary: 'Scope', content: 'Edited body', change_summary: 'Rename' };
  const first = await request('PATCH', url, owner, { ...patch, base_revision: 1 });
  assert.equal(first.current_revision, 2);
  for (const base_revision of [null, 0, false, 1.2, -1, '2', 2147483648, 1]) {
    const response = await app.inject({ method: 'PATCH', url, headers: owner.headers,
      payload: { ...patch, base_revision, module_key: 'FORBIDDEN' } });
    assert.equal(response.statusCode, base_revision === 1 ? 409 : 422, response.body);
    assert.equal(response.json().error.code, base_revision === 1 ? 'requirement_document_revision_conflict' : 'validation_failed');
  }
  assert.equal((await request('GET', url)).current_revision, 2);
});

test('requirement projections preserve original edit permissions and never cross project membership boundaries', async () => {
  const { db, app, root, owner, member, outsider, team, request, createRequirement, created_at } = await fixture();
  const created = await createRequirement(member);
  const detailUrl = `/handoff-documents/${created.document_code}`;
  for (const user of [owner, member]) {
    const library = await request('GET', `${root}/handoff`, user);
    assert.equal(library.documents[0].can_edit, false);
    assert.equal(library.documents[0].source_can_edit, true);
    const detail = await request('GET', detailUrl, user);
    assert.equal(detail.can_edit, false);
    assert.equal(detail.source_can_edit, true);
  }
  for (const url of [`${root}/handoff`, detailUrl]) {
    const anonymous = await app.inject({ method: 'GET', url });
    assert.equal(anonymous.statusCode, 401, anonymous.body);
    assert.equal(anonymous.json().error.code, 'unauthorized');
    assert.doesNotMatch(anonymous.body, /First body|Initial summary/);
    const invalidCredential = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer invalid-library-token' } });
    assert.equal(invalidCredential.statusCode, 401, invalidCredential.body);
    assert.equal(invalidCredential.json().error.code, 'unauthorized');
    const forbidden = await app.inject({ method: 'GET', url, headers: outsider.headers });
    assert.equal(forbidden.statusCode, 403, forbidden.body);
    assert.equal(forbidden.json().ok, false);
    assert.doesNotMatch(forbidden.body, /First body|Initial summary/);
  }
  const foreignProject = await insertProject(db, { team_id: team.id, name: 'Foreign project', current_snapshot: 0, created_at });
  await insertProjectMember(db, { project_id: foreignProject.id, principal_id: outsider.id, role: 'owner', display_name: 'outsider', created_at });
  const foreignModule = await insertProjectModule(db, { project_id: foreignProject.id, name: 'PRIVATE', created_at, updated_at: created_at });
  const foreign = await request('POST', `/projects/${foreignProject.code}/requirement-documents`, outsider,
    { module_code: foreignModule.code, title: 'Foreign secret', content: 'Foreign body secret' });
  const local = await request('GET', `${root}/handoff`);
  assert.deepEqual(local.documents.map(item => item.document_code), [created.document_code]);
  const foreignDenied = await app.inject({ method: 'GET', url: `/handoff-documents/${foreign.document_code}`, headers: owner.headers });
  assert.equal(foreignDenied.statusCode, 403, foreignDenied.body);
  assert.doesNotMatch(foreignDenied.body, /Foreign body secret/);

  await db.update(schema.requirementDocuments).set({ state: 'archived' }).where(eq(schema.requirementDocuments.code, created.document_code));
  const archived = await request('GET', detailUrl, member);
  assert.equal(archived.status, 'archived');
  assert.equal(archived.source_can_edit, false);
  assert.equal(archived.current_revision, 1);
  assert.equal(archived.content, '# Sign-in\n\nFirst body');
  const archivedList = await request('GET', `${root}/handoff`, member);
  assert.equal(archivedList.documents[0].status, 'archived');
  assert.equal(archivedList.documents[0].source_can_edit, false);
});

test('fixed requirement directory and projected sources reject generic writes without changing source content or homepage bindings', async () => {
  const { app, root, owner, outsider, request, createRequirement } = await fixture();
  const requirement = await createRequirement();
  const sourceUrl = `/requirement-documents/${requirement.document_code}`;
  const original = await request('GET', sourceUrl);
  const library = await request('GET', `${root}/handoff`);
  const folder = library.folders.find(item => item.system_role === 'requirements');
  const ordinaryFolder = await request('POST', `${root}/handoff/folders`, owner, { name: 'Ordinary folder' });
  const ordinary = await request('POST', `${root}/handoff/documents`, owner, { title: 'Ordinary document', content: 'Ordinary body', kind: 'general' });
  const homeView = await request('GET', `${root}/home`);
  const homeDocument = await request('POST', `${root}/handoff/documents`, owner, { folder_code: homeView.overview_folder_code, title: 'Home overview', content: 'Home body', kind: 'general' });
  await request('PUT', `${root}/home`, owner, { overview_document_code: homeDocument.document_code });
  for (const payload of [{ name: 'Renamed' }, { parent_folder_code: ordinaryFolder.folder_code }, { status: 'archived' }]) {
    const rejected = await app.inject({ method: 'PATCH', url: `/handoff-folders/${folder.folder_code}`, headers: owner.headers, payload });
    assert.equal(rejected.statusCode, 422, rejected.body);
    assert.equal(rejected.json().error.code, 'project_document_folder_system');
  }
  for (const [method, url, payload] of [
    ['POST', `${root}/handoff/folders`, { name: 'Polluting child', parent_folder_code: folder.folder_code }],
    ['PATCH', `/handoff-folders/${ordinaryFolder.folder_code}`, { parent_folder_code: folder.folder_code }],
    ['POST', `${root}/handoff/documents`, { folder_code: folder.folder_code, title: 'Polluting document', content: 'Wrong source' }],
    ['PATCH', `/handoff-documents/${ordinary.document_code}`, { folder_code: folder.folder_code, title: 'Ordinary document', content: 'Changed body', change_summary: 'Move' }],
  ]) {
    const rejected = await app.inject({ method, url, headers: owner.headers, payload });
    assert.equal(rejected.statusCode, 403, rejected.body);
    assert.equal(rejected.json().error.code, 'project_document_folder_read_only');
  }
  for (const user of [owner, outsider]) {
    const rejected = await app.inject({ method: 'PATCH', url: `/handoff-documents/${requirement.document_code}`, headers: user.headers,
      payload: { title: 'Overwritten', content: 'Wrong source', change_summary: 'Overwrite' } });
    assert.equal(rejected.statusCode, 403, rejected.body);
    assert.equal(rejected.json().error.code, user === owner ? 'project_document_source_read_only' : 'requirement_document_forbidden');
  }
  const invalidHome = await app.inject({ method: 'PUT', url: `${root}/home`, headers: owner.headers,
    payload: { overview_document_code: requirement.document_code } });
  assert.equal(invalidHome.statusCode, 422, invalidHome.body);
  assert.equal((await request('GET', `${root}/home`)).overview.document_code, homeDocument.document_code);
  assert.deepEqual(await request('GET', sourceUrl), original);
  const preservedOrdinary = await request('GET', `/handoff-documents/${ordinary.document_code}`);
  assert.equal(preservedOrdinary.content, 'Ordinary body');
  assert.equal(preservedOrdinary.current_revision, 1);
  assert.equal(preservedOrdinary.folder_code, null);
  const finalLibrary = await request('GET', `${root}/handoff`);
  assert.equal(finalLibrary.folders.length, 7);
  assert.equal(finalLibrary.documents.length, 3);
  assert.equal(finalLibrary.folders.find(item => item.folder_code === folder.folder_code).name, '需求文档');
  assert.equal(finalLibrary.folders.find(item => item.folder_code === ordinaryFolder.folder_code).parent_folder_code, null);
});

for (const kind of ['project', 'requirement']) {
  test('HTTP metadata library history reads one body out of 1/50 ' + kind + ' versions', async t => {
    const { db, app, owner, member, project, root, module, request, created_at } = await fixture();
    const native = kind === 'project';
    const body = '# Details\n\n' + 'x'.repeat(64 * 1024);
    const created = await request('POST', root + (native ? '/handoff/documents' : '/requirement-documents'), owner,
      { kind: 'doc', module_code: module.code, title: 'Guide', summary: 'Summary', content: body });
    const tables = native ? [schema.projectDocuments, schema.projectDocumentRevisions]
      : [schema.requirementDocuments, schema.requirementDocumentRevisions];
    const [documents, versions] = tables;
    const [row] = await db.select().from(documents).where(eq(documents.code, created.document_code));
    const url = '/handoff-documents/' + row.code;
    const read = async endpoint => {
      const response = await app.inject({ method: 'GET', url: endpoint, headers: owner.headers });
      assert.equal(response.statusCode, 200);
      return { data: response.json().data, bytes: response.rawPayload.length };
    };
    const compare = async endpoint => {
      const full = await read(endpoint);
      const compact = await read(endpoint + (endpoint.includes('?') ? '&' : '?') + 'history=metadata');
      t.diagnostic(kind + ' HTTP bytes at ' + full.data.current_revision + ' revisions: ' +
        JSON.stringify({ full: full.bytes, metadata: compact.bytes }));
      return { full, compact };
    };
    const first = await compare(url);
    const rows = Array.from({ length: 49 }, (_, i) => ({
      document_id: row.id, revision: i + 2, title: !native && i === 0 ? null : 'Guide', summary: 'Summary',
      content: body + i, change_summary: 'Change ' + i, created_at, created_by: member.id,
    }));
    await db.insert(versions).values(rows);
    await db.update(documents).set(native ? { revision: 50, content: rows.at(-1).content, updated_by: member.id } : { current_revision: 50 })
      .where(eq(documents.id, row.id));
    const last = await compare(url);
    assert.ok(last.compact.bytes < first.compact.bytes * 1.5);
    const responses = [first, last];
    if (!native) {
      const direct = '/requirement-documents/' + row.code + '?project=' + project.code;
      responses.push(await compare(direct));
      const version = (await read(direct + '&revision=2')).data;
      assert.deepEqual((await read(direct + '&revision=2&history=metadata')).data, version);
      assert.equal(version.revisions[0].content, rows[0].content);
      const wrong = await app.inject({ method: 'GET', headers: owner.headers,
        url: '/requirement-documents/' + row.code + '?project=' + owner.code + '&history=metadata' });
      assert.equal(wrong.statusCode, 404);
    }
    for (const { full, compact } of responses) {
      const revisions = full.data.revisions.map(({ content, ...metadata }) => metadata);
      assert.deepEqual(compact.data, { ...full.data, revisions });
    }
    const selected = await read(url + '/revisions/2');
    assert.deepEqual(selected.data, { ...last.full.data.revisions.at(-2), source_kind: kind, project_code: project.code, document_code: row.code });
    assert.ok(selected.bytes < first.compact.bytes * 1.1);
  });
}

test('library single-version HTTP authenticates before resolving version and never creates folders', async () => {
  const { app, root, owner, member, outsider, db, createRequirement, request } = await fixture();
  const doc = await request('POST', root + '/handoff/documents', owner, { title: 'Ordinary', content: 'Private body' });
  const requirement = await createRequirement();
  const design = await request('POST', root + '/architecture-documents', owner,
    { title: 'Architecture', content_kind: 'mermaid', source_content: 'flowchart LR\n A --> B', notes_markdown: 'Original' });
  const asset = await request('POST', root + '/test-assets', owner, { title: 'Test guide', content: 'Run checks' });
  await db.delete(schema.projectDocumentFolders);
  for (const [source, kind] of [[doc, 'project'], [requirement, 'requirement']]) {
    const url = '/handoff-documents/' + source.document_code;
    const read = (number, user = member) => app.inject({ method: 'GET',
      url: url + '/revisions/' + number + '?principal_code=' + owner.code, headers: user?.headers });
    for (const version of ['0', '1.5', '1e0', '-1', '1x', '9007199254740992']) {
      const invalid = await read(version);
      assert.equal(invalid.statusCode, 422, invalid.body);
      assert.equal(invalid.json().error.code, 'project_document_revision_invalid');
    }
    for (const version of [0, 1, 2]) {
      assert.equal((await read(version, null)).statusCode, 401);
      assert.equal((await read(version, outsider)).statusCode, 403);
    }
    const missing = await read(2);
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json().error.code, kind + '_document_revision_not_found');
    assert.equal((await read(1)).json().data.source_kind, kind);
    assert.equal((await request('GET', url + '?history=metadata', member)).source_kind, kind);
  }
  const path = '/handoff-documents/' + design.document_code;
  const embedded = await request('GET', path + '?history=metadata', member);
  assert.deepEqual(embedded.architecture_document, await request('GET', '/architecture-documents/' + design.document_code + '?history=metadata', member));
  assert.equal(embedded.content, 'Original');
  assert.ok(!('content' in embedded.revisions[0]));
  const testing = await request('GET', '/handoff-documents/' + asset.code + '?history=metadata', member);
  assert.equal(testing.source_kind, 'testing');
  assert.equal(testing.content, 'Run checks');
  assert.equal(testing.revisions[0].content, 'Run checks');
  const unsupported = await app.inject({ method: 'GET', url: path + '/revisions/1', headers: owner.headers });
  assert.equal(unsupported.statusCode, 404);
  assert.equal(unsupported.json().error.code, 'project_document_not_found');
  assert.deepEqual(await db.select().from(schema.projectDocumentFolders), []);
});
