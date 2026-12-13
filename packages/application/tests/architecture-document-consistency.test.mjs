import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createArchitectureDocumentUseCases } from '../dist/index.js';
import { insertProject, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);
const { architectureDocuments: documents, architectureDocumentRevisions: versions } = schema;
const preview = '<svg xmlns="http://www.w3.org/2000/svg"><text>Origin</text></svg>';

function success(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.data;
}

async function setup() {
  const { db } = fixture;
  const { team, project, users } = await seedWorkspaceProject(db, { users: [
    { key: 'author', account: 'author', displayName: 'Author', legacyCode: 'OLD-AUTHOR' },
    { key: 'admin', account: 'admin', displayName: 'Admin', projectRole: 'admin' },
    { key: 'reader', account: 'reader', displayName: 'Reader', projectRole: 'viewer' },
  ] });
  const service = createArchitectureDocumentUseCases(db);
  const input = { projectCode: project.code, principalCode: users.author.code, title: 'Entry point', summary: 'Alpha',
    contentKind: 'mermaid', sourceContent: 'flowchart LR\n A --> B\n', previewSvg: preview, notesMarkdown: 'Notes' };
  const saved = success(await service.createDocument(input));
  const [document] = await db.select().from(documents).where(eq(documents.code, saved.document_code));
  const edit = { documentCode: document.code, principalCode: users.admin.code, baseRevision: 1, changeSummary: 'Refresh notes', notesMarkdown: 'Updated' };
  return { db, team, project, users, service, input, document, edit, saved };
}

function observed(db) {
  const statements = [];
  const store = drizzle(db.$client, { schema, logger: { logQuery(query, params) { statements.push({ query, binds: params.length }); } } });
  return { service: createArchitectureDocumentUseCases(store), async measure(work) {
    statements.length = 0;
    const data = success(await work());
    return { data, sql: statements.map(row => row.query),
      budget: { queries: statements.length, binds: Math.max(...statements.map(row => row.binds)) } };
  } };
}

test('architecture lists use a fixed query budget for 1/50 documents, with scoped search and stable order', async t => {
  const { db, project, users, document } = await setup();
  const { measure, service } = observed(db);
  const list = query => measure(() => service.listDocuments({ projectCode: project.legacy_code, principalCode: users.author.legacy_code, query }));
  const first = await list();
  assert.equal(first.data.length, 1);
  const extra = await db.insert(documents).values(Array.from({ length: 49 }, (_, index) => ({
    title: 'Diagram ' + index, project_id: project.id, content_kind: 'mermaid', summary: 'Group',
    owner_principal_id: index % 2 ? users.author.id : users.admin.id, created_at: document.created_at, updated_at: document.updated_at,
  }))).returning();
  const last = await list();
  t.diagnostic('1/50 architecture documents ' + JSON.stringify([first.budget, last.budget]));
  assert.deepEqual(last.data.map(row => row.document_code), [...extra].reverse().map(row => row.code).concat(document.code));
  assert.equal(last.data[0].owner_principal_code, users.admin.code);
  assert.equal(last.data[0].can_edit, false);
  assert.equal(last.data[1].can_edit, true);
  assert.deepEqual((await list('  ALPHA  ')).data, first.data);
  assert.deepEqual((await list('nothing')).data, []);
  assert.deepEqual(first.budget, last.budget);
  assert.ok(last.budget.queries <= 2);
  assert.doesNotMatch(last.sql.join(' '), /architecture_document_revisions|source_content|preview_svg|password_hash/);
});

test('detail fetches all revision payloads once and uses no author ID list for 1/50 creators', async t => {
  const { db, document, users, saved } = await setup();
  const { measure, service } = observed(db);
  const detail = () => measure(() => service.getDocument(document.code, users.author.legacy_code));
  const first = await detail();
  const creators = await db.insert(schema.users).values(Array.from({ length: 49 }, (_, i) => ({
    account: 'creator' + i, display_name: 'Creator ' + i, created_at: 't0',
  }))).returning();
  await db.insert(versions).values(creators.map((actor, i) => ({
    document_id: document.id, revision: i + 2, title: 'View', summary: '', content_kind: 'mermaid',
    source_content: 'flowchart LR\n A --> B' + i, notes_markdown: '', change_summary: 'Saved',
    created_by: actor.id, created_at: 't1',
  })));
  await db.update(documents).set({ title: 'View', summary: '', current_revision: 50 }).where(eq(documents.id, document.id));
  const last = await detail();
  t.diagnostic('1/50 architecture revisions ' + JSON.stringify([first.budget, last.budget]));
  assert.deepEqual(first.data, saved);
  assert.equal(last.data.current_revision, 50);
  assert.equal(last.data.revisions.length, 50);
  assert.deepEqual(last.data.revisions.at(-1), saved.revisions[0]);
  assert.equal(last.data.revisions[0].created_by_user_code, creators.at(-1).code);
  assert.equal(last.data.source_content, last.data.revisions[0].source_content);
  assert.equal(last.data.preview_svg, null);
  assert.deepEqual(first.budget, last.budget);
  assert.ok(last.budget.queries <= 5);
  assert.equal(last.sql.filter(query => /source_content/.test(query)).length, 1);
  assert.doesNotMatch(last.sql.join(' '), /password_hash|bind_token_hash/);
});

test('a successful revision does not fetch the previous diagram payload twice or query outside its transaction after commit', async () => {
  const { db, edit, users } = await setup();
  const { measure, service } = observed(db);
  const result = await measure(() => service.reviseDocument({ ...edit, principalCode: users.author.legacy_code }));
  assert.equal(result.data.revisions[0].created_by_user_code, users.author.code);
  assert.equal(result.data.preview_svg, preview);
  assert.equal(result.sql.filter(query => /^select.*source_content/is.test(query)).length, 1);
  assert.match(result.sql.at(-1), /^commit/i);
});

test('document header, permissions and revisions come from the same snapshot', async () => {
  const { service, document, users, saved } = await setup();
  const read = () => service.getDocument(document.code, users.author.code);
  const before = success(await fixture.overlap(holder => holder.query('lock table architecture_document_revisions in access exclusive mode'),
    read, async (holder, blocked) => {
      assert.ok(blocked);
      const tx = drizzle(holder, { schema });
      await tx.update(documents).set({ current_revision: 2, title: 'Later' }).where(eq(documents.id, document.id));
      await tx.insert(versions).values({ document_id: document.id, revision: 2, title: 'Later', summary: 'Alpha',
        content_kind: 'mermaid', source_content: 'flowchart LR\n X --> Y', change_summary: 'Later', created_by: users.admin.id, created_at: 't2' });
      await tx.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, users.author.id));
    }));
  assert.deepEqual(before, saved);
  assert.equal((await read()).error?.code, 'user_not_found');
});

for (const target of ['account', 'project']) {
  test('architecture creation cannot cross a concurrent change to the ' + target, async () => {
    const { db, service, project, users, input } = await setup();
    const result = await fixture.overlap(holder => target === 'project'
      ? holder.query("update projects set status = 'archived' where id = $1", [project.id])
      : holder.query("update users set status = 'disabled' where id = $1", [users.author.id]),
    () => service.createDocument({ ...input, title: 'Blocked' }));
    assert.equal(result.error?.code, target === 'project' ? 'project_archived' : 'project_forbidden');
    assert.equal((await db.select().from(documents)).length, 1);
    assert.equal((await db.select().from(versions)).length, 1);
    assert.equal((await db.select().from(schema.auditEvents)).length, 1);
  });
}

test('metadata history reads only one diagram payload for 1/50 revisions and keeps write responses compact', async t => {
  const { db, service, input, users } = await setup();
  const large = { ...input, sourceContent: 'flowchart LR\n A[' + 'a'.repeat(64 * 1024) + '] --> B',
    notesMarkdown: 'n'.repeat(8192), previewSvg: '<svg xmlns="http://www.w3.org/2000/svg"><text>' + 'p'.repeat(4096) + '</text></svg>' };
  const saved = success(await service.createDocument({ ...large, history: 'metadata' }));
  const [doc] = await db.select().from(documents).where(eq(documents.code, saved.document_code));
  const read = async operation => {
    const client = await db.$client.connect();
    let bytes = 0, count = 0;
    try {
      const store = drizzle({ query: async (...args) => {
        const result = await client.query(...args);
        bytes += Buffer.byteLength(JSON.stringify(result.rows));
        count++;
        return result;
      } }, { schema });
      const data = success(await operation(createArchitectureDocumentUseCases(store)));
      return { data, bytes, count };
    } finally {
      client.release();
    }
  };
  const measure = async () => {
    const old = await read(api => api.getDocument(doc.code, users.author.code));
    const compact = await read(api => api.getDocument(doc.code, users.author.code, 'metadata'));
    t.diagnostic('architecture SQL row JSON bytes at ' + old.data.current_revision + ' revisions: ' +
      JSON.stringify({ full: old.bytes, metadata: compact.bytes, fullQueries: old.count, metadataQueries: compact.count }));
    return { old, compact };
  };
  const one = await measure();
  await db.insert(versions).values(Array.from({ length: 49 }, (_, i) => ({
    document_id: doc.id, revision: i + 2, title: doc.title, summary: doc.summary, content_kind: 'mermaid',
    source_content: large.sourceContent + i, notes_markdown: large.notesMarkdown + i, preview_svg: large.previewSvg,
    change_summary: 'Saved', created_by: users.admin.id, created_at: 't1',
  })));
  await db.update(documents).set({ current_revision: 50 }).where(eq(documents.id, doc.id));
  const many = await measure();
  assert.deepEqual(saved, one.compact.data);
  assert.ok(many.old.bytes > one.old.bytes * 40);
  assert.ok(many.compact.bytes < one.compact.bytes * 1.5);
  assert.equal(many.compact.count, one.compact.count);
  assert.ok(many.compact.count <= 5);
  for (const { old, compact } of [one, many]) {
    const revisions = old.data.revisions.map(({ source_content, notes_markdown, preview_svg, ...metadata }) => metadata);
    assert.deepEqual(compact.data, { ...old.data, revisions });
  }
  const single = await read(api => api.getRevision(doc.code, users.reader.code, 2));
  assert.deepEqual(single.data, { document_code: doc.code, project_code: saved.project_code, ...many.old.data.revisions.at(-2) });
  assert.ok(single.bytes < one.old.bytes * 1.1);
  const changed = await read(api => api.reviseDocument({ documentCode: doc.code, principalCode: users.author.code,
    baseRevision: 50, changeSummary: 'Only notes', notesMarkdown: 'New notes', history: 'metadata' }));
  assert.ok(changed.bytes < one.compact.bytes * 1.5);
  assert.equal(changed.data.preview_svg, large.previewSvg);
  assert.equal(changed.data.source_content, many.old.data.source_content);
  assert.equal(changed.data.notes_markdown, 'New notes');
  assert.equal(changed.data.revisions.length, 51);
  assert.deepEqual(changed.data, success(await service.getDocument(doc.code, users.author.code, 'metadata')));
});

test('a revision is scoped to its authorized document, never substituted from another revision or document', async () => {
  const { db, service, users, project, document, edit, input, saved } = await setup();
  const second = success(await service.reviseDocument({ ...edit, history: 'metadata' }));
  const other = success(await service.createDocument({ ...input, title: 'Other' }));
  const [outsider] = await db.insert(schema.users).values({ account: 'outsider', display_name: 'Outsider', created_at: 't0' }).returning();
  const revision = (number, principal = users.reader.code, code = document.code) => service.getRevision(code, principal, number);
  assert.equal(second.current_revision, 2);
  assert.deepEqual(success(await revision(1)), { document_code: document.code, project_code: project.code, ...saved.revisions[0] });
  for (const number of [0, -1, 1.2, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
    assert.equal((await revision(number)).error?.code, 'architecture_document_revision_invalid');
  }
  for (const number of [3, Number.MAX_SAFE_INTEGER]) {
    assert.equal((await revision(number)).error?.code, 'architecture_document_revision_not_found');
  }
  assert.equal((await revision(1, users.author.code, 'missing')).error?.code, 'architecture_document_not_found');
  assert.equal((await revision(2, users.admin.code, other.document_code)).error?.code, 'architecture_document_revision_not_found');
  // Even when its head advertises a later version, a gap cannot borrow revision 2 from the first document.
  await db.update(documents).set({ current_revision: 3 }).where(eq(documents.code, other.document_code));
  assert.equal((await revision(2, users.admin.code, other.document_code)).error?.code, 'architecture_document_revision_not_found');
  for (const number of [1, 0, 3]) assert.equal((await revision(number, outsider.code)).error?.code, 'architecture_document_forbidden');
  await db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, project.id));
  assert.equal(success(await revision(2)).notes_markdown, 'Updated');
  assert.equal(success(await service.getDocument(document.code, users.author.code, 'metadata')).can_edit, false);
  await db.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, users.reader.id));
  assert.equal((await revision(1)).error?.code, 'user_not_found');
});

for (const target of ['manager', 'author', 'viewer', 'manager and stale base', 'project association']) {
  test('architecture revision rechecks ' + target + ' after waiting on the current document', async () => {
    const { db, team, project, document, users, edit, service } = await setup();
    const other = await insertProject(db, { teamId: team.id, name: 'Private' });
    const command = { ...edit, principalCode: target === 'author' ? users.author.code : users.admin.code,
      baseRevision: target === 'manager and stale base' ? 2 : 1 };
    const result = await fixture.overlap(
      holder => holder.query('select id from architecture_documents where id = $1 for update', [document.id]),
      () => service.reviseDocument(command),
      async (holder, blocked) => {
        assert.ok(blocked);
        if (target === 'project association') {
          await holder.query('update architecture_documents set project_id = $1 where id = $2', [other.id, document.id]);
        } else if (target === 'author') {
          await holder.query('update architecture_documents set owner_principal_id = $1 where id = $2', [users.reader.id, document.id]);
        } else await holder.query('update members set role = $1 where project_id = $2 and principal_id = $3',
          [target === 'viewer' ? 'viewer' : 'member', project.id, users.admin.id]);
      });
    const expected = target === 'viewer' ? 'project_forbidden' : target === 'project association'
      ? 'architecture_document_not_found' : 'architecture_document_forbidden';
    assert.equal(result.error?.code, expected, JSON.stringify(result.error));
    assert.equal((await db.select().from(documents))[0].current_revision, 1);
    assert.equal((await db.select().from(versions)).length, 1);
    assert.equal((await db.select().from(schema.auditEvents)).length, 1);
  });
}
