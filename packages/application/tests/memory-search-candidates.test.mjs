import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { createMemorySliceUseCases, reconcileProjectMaterialIndexes } from '../dist/index.js';

const baseUrl = process.env.TSP_TEST_DATABASE_URL;

async function searchFixture(db) {
  const query = (text, params = []) => db.$client.query(text, params).then(result => result.rows);
  const [project] = await query("select id, code from projects where name='Fixture A'");
  const [principal] = await query("select id, code from users where account='integrity.fixture'");
  const memory = createMemorySliceUseCases(db);
  const actor = { projectCode: project.code, principalCode: principal.code, scope: 'project' };
  return { query, project, principal, search: input => memory.searchEvidence({ ...actor, ...input }) };
}

test('PG candidate limits preserve older exact, primary, alternate, and date-window matches',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'memorylanes', async db => {
    const { query, project, principal, search } = await searchFixture(db);
    const [receipt] = await query(
      `insert into memory_capture_receipts (project_id, principal_id, session_key, event_key, source_hash)
       values ($1, $2, 'fixture-session', 'fixture-event', 'fixture') returning id`, [project.id, principal.id],
    );
    const older = await query(
      `insert into memory_fragments (receipt_id, state, text, search_tsv, created_at)
       select $1, 'discussed', text, to_tsvector('simple', text), '2026-10-24T00:00:00Z'
       from unnest($2::text[]) as source(text) returning code, text`,
      [receipt.id, ['payment failover recovery', 'payment failover confirmed recovery', 'compactor checked safety']],
    );
    const source = text => older.find(row => row.text === text).code;
    await query(
      `insert into memory_fragments (receipt_id, state, text, search_tsv, created_at)
       select $1, 'discussed', 'payment compactor noise ' || i,
              to_tsvector('simple', 'payment compactor noise'), '2026-10-25T00:00:00Z'
       from generate_series(1, 130) as i`, [receipt.id],
    );

    const results = await search({ query: 'payment failover recovery', alternates: ['compactor checked safety'] });
    assert.equal(results[0]?.data.source, source('payment failover recovery'));
    assert.ok(results.some(row => row.fts && row.data.source === source('payment failover confirmed recovery')));
    assert.ok(results.some(row => row.fts && row.data.source === source('compactor checked safety')));
    assert.equal(new Set(results.map(row => row.data.source)).size, results.length);

    const rewritten = await search({ query: 'unmatched', alternates: ['compactor safety'] });
    assert.equal(rewritten.find(row => row.fts)?.data.source, source('compactor checked safety'));

    const from = '2026-10-24T00:00:00Z';
    const dated = await search({ query: 'payment', dateFrom: from, dateTo: from });
    assert.deepEqual(new Set(dated.map(row => row.data.source)), new Set([
      source('payment failover recovery'), source('payment failover confirmed recovery'),
    ]));

    const targetCode = source('payment failover recovery');
    const [mention] = await query(
      `with document as (
         insert into project_documents (project_id, title, content, revision, status, created_by, created_at, updated_by, updated_at)
         values ($1, 'Reference notes', $3, 1, 'active', $2, now(), $2, now()) returning id, title, content
       )
       insert into project_document_revisions (document_id, revision, title, content, change_summary, created_by, created_at)
       select id, 1, title, content, 'fixture', $2, now() from document returning code`,
      [project.id, principal.id, 'See also ' + targetCode],
    );
    const located = await search({ query: targetCode });
    assert.deepEqual(located.map(row => row.data.source), [targetCode, mention.code]);
  }));

test('stale material indexes do not consume a search lane’s candidate quota',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'memorymateriallane', async db => {
    const { query, project, principal, search } = await searchFixture(db);
    const [document] = await query(
      `insert into project_documents (project_id, title, content, revision, status, created_by, created_at, updated_by, updated_at)
       values ($1, 'Billing guide', 'billing safeguards', 1, 'active', $2, now(), $2, now())
       returning id`, [project.id, principal.id],
    );
    const [revision] = await query(
      `insert into project_document_revisions (document_id, revision, title, content, change_summary, created_by, created_at)
       values ($1, 1, 'Billing guide', 'billing safeguards', 'fixture', $2, now()) returning code`,
      [document.id, principal.id],
    );
    await reconcileProjectMaterialIndexes(db, BigInt(project.id));
    await query(
      `insert into project_material_index_versions
       (project_id, source_kind, object_code, revision, revision_code, metadata_hash, source_citation, path,
        title, summary, summary_origin, text_searchable, search_tsv, created_at)
       select $1, 'project', acp_generate_public_code(), 1, acp_generate_public_code(), repeat('a', 64),
              acp_generate_public_code(), 'archive/' || i, 'billing guide', 'billing note', 'authored', true,
              to_tsvector('simple', 'billing guide'), now() + interval '1 day'
       from generate_series(1, 65) as i`, [project.id],
    );
    const results = await search({ query: 'billing' });
    assert.deepEqual(results.map(row => row.data.source), [revision.code]);
    assert.equal(results[0].data.sourceKind, 'project_material');
  }));

test('current native document search keeps lexical evidence beyond its preview',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'memorydoclane', async db => {
    const { query, project, principal, search } = await searchFixture(db);
    const content = 'padding '.repeat(225) + 'orchestration controls for fencing';
    const [document] = await query(
      `insert into project_documents (project_id, title, content, revision, status, created_by, created_at, updated_by, updated_at)
       values ($1, 'Internal notes', $3, 1, 'active', $2, '2026-10-24T00:00:00Z', $2, '2026-10-24 08:00:00+08')
       returning id, code`, [project.id, principal.id, content],
    );
    const [revision] = await query(
      `insert into project_document_revisions (document_id, revision, title, content, change_summary, created_by, created_at)
       values ($1, 1, 'Internal notes', $3, 'fixture', $2, '2026-10-24T00:00:00Z') returning code`,
      [document.id, principal.id, content],
    );
    const result = await search({
      query: 'orchestration fencing', dateFrom: '2026-10-24T00:00:00Z', dateTo: '2026-10-24T00:00:00Z',
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].data.source, revision.code);
    assert.equal(result[0].fts, true);
    assert.ok(result[0].data.text.length <= 1600);
    assert.doesNotMatch(result[0].data.text, /orchestration/);
    assert.equal((await search({ query: document.code }))[0]?.data.source, revision.code);
  }));

test('native document search stays within the selected project for a shared topic',
  { skip: !baseUrl }, async () => withIntegrityFixture(baseUrl, 'memorydocscope', async db => {
    const { query, principal } = await searchFixture(db);
    const seeded = await query(
      `with documents as (
         insert into project_documents (project_id, title, content, revision, status, created_by, created_at, updated_by, updated_at)
         select id, 'Release checklist', 'Release checklist for ' || name, 1, 'active', $1, now(), $1, now()
         from projects where name in ('Fixture A', 'Fixture B') returning id, project_id, title, content
       ), revisions as (
         insert into project_document_revisions (document_id, revision, title, content, change_summary, created_by, created_at)
         select id, 1, title, content, 'initial draft', $1, now() from documents returning document_id, code
       )
       select projects.code as project_code, revisions.code as source_code from documents
       join projects on projects.id = documents.project_id
       join revisions on revisions.document_id = documents.id`, [principal.id],
    );
    assert.equal(seeded.length, 2);
    const memory = createMemorySliceUseCases(db);
    for (const { project_code: projectCode, source_code: sourceCode } of seeded) {
      const results = await memory.search({ projectCode, principalCode: principal.code, scope: 'project', query: 'release checklist' });
      assert.deepEqual(results.map(row => row.source), [sourceCode]);
    }
  }));
