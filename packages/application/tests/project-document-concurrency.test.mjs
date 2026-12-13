import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createProjectDocumentUseCases } from '../dist/index.js';
import { insertProject, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

function data(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

async function setup() {
  const db = fixture.db;
  const { project, team, users: { author } } = await seedWorkspaceProject(db, { users: [
    { key: 'author', account: 'editor', displayName: 'Editor', projectRole: 'member' },
  ] });
  const library = createProjectDocumentUseCases(db);
  const actor = { projectCode: project.code, principalCode: author.code };
  const create = { ...actor, kind: 'doc', title: 'Release notes', content: 'Initial' };
  const revision = { principalCode: author.code, title: 'Revised', content: 'Revised', changeSummary: 'Correction' };
  async function folder(name) {
    const { folder_code } = data(await library.createFolder({ ...actor, name }));
    const [row] = await db.select().from(schema.projectDocumentFolders).where(eq(schema.projectDocumentFolders.code, folder_code));
    return row;
  }
  // Commit a competing change only after the second connection has reached a lock.
  const queue = (change, write) => fixture.overlap(async holder => {
    await holder.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', ['project:' + project.id]);
    await change(holder);
  }, write);
  const demote = holder => holder.query("update members set role = 'viewer' where project_id = $1 and principal_id = $2",
    [project.id, author.id]);
  return { db, project, team, library, actor, create, revision, folder, queue, demote };
}

test('a queued document revision checks current permissions before disclosing a version conflict', async () => {
  const { library, create, revision, queue, demote } = await setup();
  const doc = data(await library.createDocument(create));
  const denied = await queue(demote, () => library.reviseDocument({
    ...revision, documentCode: doc.document_code, baseRevision: 2,
  }));
  assert.equal(denied.error?.code, 'project_forbidden');
  assert.equal(data(await library.getDocument(doc.document_code, create.principalCode)).current_revision, 1);
});

test('a stale revision checks metadata only, including revocation during the document row wait', async () => {
  const { db, library, create, revision, demote } = await setup();
  const doc = data(await library.createDocument({ ...create, content: 'Body'.repeat(40000) }));
  const selections = [];
  const measured = createProjectDocumentUseCases(drizzle(db.$client, { schema, logger: { logQuery(query) {
    if (/from "project_documents"/i.test(query)) selections.push(query);
  } } }));
  const stale = { ...revision, documentCode: doc.document_code, baseRevision: 3 };
  assert.equal((await measured.reviseDocument(stale)).error?.code, 'project_document_revision_conflict');
  const denied = await fixture.overlap(
    holder => holder.query('select id from project_documents where code = $1 for update', [doc.document_code]),
    () => measured.reviseDocument(stale), demote);
  assert.equal(denied.error?.code, 'project_forbidden');
  assert.ok(selections.length > 0);
  assert.ok(selections.every(query => !query.includes('"content"')), 'a rejected edit does not need the stored body');
});

test('creating and moving documents rechecks the destination after waiting for its archive', async () => {
  const { db, library, create, revision, folder, queue } = await setup();
  const target = await folder('Destination');
  const doc = data(await library.createDocument(create));
  for (const write of [
    () => library.createDocument({ ...create, folderCode: target.code }),
    () => library.reviseDocument({ ...revision, documentCode: doc.document_code, folderCode: target.code }),
  ]) {
    await db.update(schema.projectDocumentFolders).set({ status: 'active' }).where(eq(schema.projectDocumentFolders.id, target.id));
    const denied = await queue(holder => holder.query("update project_document_folders set status = 'archived' where id = $1", [target.id]), write);
    assert.equal(denied.error?.code, 'project_document_folder_archived');
  }
  assert.equal((await db.select().from(schema.projectDocumentRevisions)).length, 1);
  assert.equal((await db.select().from(schema.projectDocuments)).length, 1);
});

test('omitted folder and document kind come from the locked document in both response and audit', async () => {
  const { db, library, create, revision, folder, queue } = await setup();
  const destination = await folder('Moved');
  const doc = data(await library.createDocument(create));
  const updated = data(await queue(holder => holder.query(
    "update project_documents set folder_id = $1, kind = 'api' where code = $2", [destination.id, doc.document_code]),
  () => library.reviseDocument({ ...revision, documentCode: doc.document_code })));
  assert.equal(updated.folder_code, destination.code);
  assert.equal(updated.kind, 'api');
  const [event] = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'project_document.revised'));
  assert.equal(JSON.parse(event.payload).folder_code, destination.code);
  assert.equal(JSON.parse(event.payload).kind, 'api');
  assert.equal(event.base_snapshot, 1);
});

test('a document transferred to another project cannot be changed under its previous authorization', async () => {
  const { db, team, library, create, revision, queue } = await setup();
  const other = await insertProject(db, { teamId: team.id, name: 'Private' });
  const doc = data(await library.createDocument(create));
  const denied = await queue(holder => holder.query('update project_documents set project_id = $1 where code = $2',
    [other.id, doc.document_code]), () => library.reviseDocument({ ...revision, documentCode: doc.document_code }));
  assert.equal(denied.ok, false);
  const [stored] = await db.select().from(schema.projectDocuments);
  assert.equal(stored.content, create.content);
  assert.equal(stored.revision, 1);
  assert.equal((await db.select().from(schema.projectDocumentRevisions)).length, 1);
});

test('foreign folder links stay hidden and require an explicit local destination to repair', async () => {
  const { db, team, library, create, revision, folder } = await setup();
  const target = await folder('Original');
  const doc = data(await library.createDocument({ ...create, folderCode: target.code }));
  const other = await insertProject(db, { teamId: team.id, name: 'Private' });
  await db.update(schema.projectDocumentFolders).set({ project_id: other.id, name: 'Foreign folder' })
    .where(eq(schema.projectDocumentFolders.id, target.id));
  const detail = data(await library.getDocument(doc.document_code, create.principalCode));
  assert.equal(detail.folder_name, null);
  assert.equal(detail.folder_code, null);
  const edit = { ...revision, documentCode: doc.document_code, baseRevision: 1 };
  assert.equal((await library.reviseDocument(edit)).error?.code, 'project_document_folder_not_found');
  const restored = data(await library.reviseDocument({ ...edit, folderCode: null }));
  assert.equal(restored.current_revision, 2);
  assert.equal(restored.folder_code, null);
});

test('a folder create reauthorizes before initializing system folders or adding content', async () => {
  const { db, library, actor, queue, demote } = await setup();
  const denied = await queue(demote, () => library.createFolder({ ...actor, name: 'Private' }));
  assert.equal(denied.error?.code, 'project_forbidden');
  assert.deepEqual(await db.select().from(schema.projectDocumentFolders), []);
});

test('opposite folder moves cannot turn two sibling folders into a cycle', async () => {
  const { db, library, actor, folder, queue } = await setup();
  const a = await folder('A');
  const b = await folder('B');
  const rejected = await queue(holder => holder.query('update project_document_folders set parent_id = $1 where id = $2',
    [a.id, b.id]), () => library.updateFolder({ ...actor, folderCode: a.code, parentFolderCode: b.code }));
  assert.equal(rejected.error?.code, 'project_document_folder_cycle');
  const [root] = await db.select().from(schema.projectDocumentFolders).where(eq(schema.projectDocumentFolders.id, a.id));
  assert.equal(root.parent_id, null);
});

test('an existing folder cycle remains readable and recoverable without allowing more nesting', async () => {
  const { db, library, actor, folder } = await setup();
  const a = await folder('A');
  const b = await folder('B');
  await db.update(schema.projectDocumentFolders).set({ parent_id: b.id }).where(eq(schema.projectDocumentFolders.id, a.id));
  await db.update(schema.projectDocumentFolders).set({ parent_id: a.id }).where(eq(schema.projectDocumentFolders.id, b.id));
  const read = async () => data(await library.listLibrary(actor)).folders.filter(row => !row.system_role);
  assert.deepEqual((await read()).map(row => row.can_create_folder), [false, false]);
  const rejected = await library.createFolder({ ...actor, parentFolderCode: a.code, name: 'Nested' });
  assert.equal(rejected.error?.code, 'project_document_folder_cycle');
  data(await library.updateFolder({ ...actor, folderCode: b.code, parentFolderCode: null }));
  assert.deepEqual((await read()).map(row => row.can_create_folder), [true, true]);
});

test('folder and document writes cannot enter a branch moved into a source collection', async () => {
  const { db, library, actor, create, folder, queue } = await setup();
  const root = await folder('Old branch');
  const ordinary = await folder('Ordinary');
  const [source] = await db.select().from(schema.projectDocumentFolders)
    .where(eq(schema.projectDocumentFolders.system_role, 'requirements'));
  const blocked = await queue(holder => holder.query('update project_document_folders set parent_id = $1 where id = $2',
    [source.id, root.id]), () => library.createDocument({ ...create, folderCode: root.code }));
  assert.equal(blocked.error?.code, 'project_document_folder_read_only');
  const move = await library.updateFolder({ ...actor, folderCode: ordinary.code, parentFolderCode: root.code });
  assert.equal(move.error?.code, 'project_document_folder_read_only');
  assert.equal(data(await library.updateFolder({ ...actor, folderCode: root.code, parentFolderCode: null })).can_create_folder, true);
});

test('library folder permissions use one consistent folder list without repeated ancestor queries', async t => {
  const { db, library, actor, folder } = await setup();
  const root = await folder('Root');
  const system = data(await library.listLibrary(actor)).folders.find(item => item.system_role === 'standards');
  const [standards] = await db.select().from(schema.projectDocumentFolders)
    .where(eq(schema.projectDocumentFolders.code, system.folder_code));
  let reads = 0;
  const measured = createProjectDocumentUseCases(drizzle(db.$client, { schema, logger: { logQuery(query) {
    if (/from "project_document_folders"/i.test(query)) reads++;
  } } }));
  data(await measured.listLibrary(actor));
  const baseline = reads;
  for (const parent of [root, standards]) {
    let parentId = parent.id;
    for (let index = 0; index < 8; index++) {
      const [nested] = await db.insert(schema.projectDocumentFolders).values({
        project_id: parent.project_id, parent_id: parentId, created_by: root.created_by,
        name: parent.name + index, created_at: 'old', updated_at: 'old',
      }).returning();
      parentId = nested.id;
    }
  }
  reads = 0;
  const { folders } = data(await measured.listLibrary(actor));
  assert.equal(folders.find(row => row.name === 'Root7').can_create_folder, true);
  assert.equal(folders.find(row => row.name === standards.name + '7').can_create_folder, false);
  t.diagnostic('Folder SELECTs for flat and nested libraries: ' + baseline + ' vs ' + reads);
  assert.equal(reads, baseline);
});

test('queued folder patches preserve other fields and reject active sibling name collisions', async () => {
  const { library, actor, folder, queue } = await setup();
  const a = await folder('A');
  const b = await folder('B');
  const updated = data(await queue(holder => holder.query(
    "update project_document_folders set name = 'Renamed', parent_id = $1 where id = $2", [b.id, a.id]),
  () => library.updateFolder({ ...actor, folderCode: a.code, status: 'archived' })));
  assert.equal(updated.name, 'Renamed');
  assert.equal(updated.parent_folder_code, b.code);
  const conflict = await library.updateFolder({ ...actor, folderCode: a.code, parentFolderCode: null, name: 'b', status: 'active' });
  assert.equal(conflict.error?.code, 'project_document_folder_duplicate');
});

test('folder and document writes roll back with a failed audit entry', async () => {
  const { db, library, actor, create, revision, folder } = await setup();
  const initial = await folder('A');
  const doc = data(await library.createDocument(create));
  await db.execute(sql`alter table audit_events add constraint test_reject_library_audit
    check (entity_type not in ('project_document', 'project_document_folder')) not valid`);
  try {
    for (const write of [
      () => library.createFolder({ ...actor, name: 'B' }),
      () => library.updateFolder({ ...actor, folderCode: initial.code, name: 'Renamed' }),
      () => library.createDocument(create),
      () => library.reviseDocument({ ...revision, documentCode: doc.document_code }),
    ]) assert.equal((await write()).error?.code, 'internal_error');
    const folders = await db.select().from(schema.projectDocumentFolders);
    assert.deepEqual(folders.filter(row => !row.system_role), [initial]);
    assert.equal((await db.select().from(schema.projectDocuments)).length, 1);
    assert.equal((await db.select().from(schema.projectDocumentRevisions)).length, 1);
  } finally {
    await db.execute(sql`alter table audit_events drop constraint test_reject_library_audit`);
  }
});
