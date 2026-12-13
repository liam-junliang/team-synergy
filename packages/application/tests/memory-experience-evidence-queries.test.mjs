import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { reconcileProjectMaterialIndexes } from '../dist/index.js';
import { resolveExperienceEvidence } from '../dist/memory-experience-evidence.js';
import { MATERIAL_BODY_LIMIT } from '../dist/project-material-body.js';
import { insertProject, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);
const stamp = '2026-10-22T11:00:00Z';
const conditions = { system: 'Checkout', version: 'build-42', symptom: 'Retry stalls' };
const recommendation = 'Check the timeout';
const quote = 'Checkout build-42 Retry stalls';
const body = quote + '. ' + recommendation + '.';

async function seed() {
  const db = fixture.db;
  const { team, project, users } = await seedWorkspaceProject(db, { users: [
    { key: 'owner', account: 'evidence.owner', displayName: 'Owner', projectRole: 'owner', teamRole: 'owner' },
    { key: 'reader', account: 'evidence.reader', displayName: 'Reader', projectRole: 'viewer' },
  ] });
  return { db, team, project, users, actor: { projectCode: project.code, principalCode: users.reader.code },
    owner: { owner_principal_id: users.owner.id, project_id: project.id, created_at: stamp, updated_at: stamp },
    revision: { revision: 1, change_summary: 'Initial', created_by: users.owner.id, created_at: stamp } };
}

async function document(f, name, content = 'Background information.\n'.repeat(100) + body, projectId = f.project.id) {
  const [doc] = await f.db.insert(schema.projectDocuments).values({
    project_id: projectId, kind: 'doc', title: name, content, revision: 1,
    created_by: f.users.owner.id, updated_by: f.users.owner.id, created_at: stamp, updated_at: stamp,
  }).returning({ id: schema.projectDocuments.id, code: schema.projectDocuments.code });
  const [revision] = await f.db.insert(schema.projectDocumentRevisions).values({
    ...f.revision, document_id: doc.id, title: name, content,
  }).returning({ code: schema.projectDocumentRevisions.code });
  return { ...doc, source: revision.code };
}

function check(source, value = quote, extra = {}) {
  return { evidence: { kind: 'memory', source, quote: value }, conditions, recommendation, observations: [quote, 'unrelated'], ...extra };
}

// Count actual wire queries on one client, including transaction control and any fallback reads.
async function measure(f, checks, afterDiscovery) {
  const client = await f.db.$client.connect();
  const budget = { queries: 0, rows: 0, bytes: 0, largest: 0 };
  try {
    const db = drizzle({ query: async (...args) => {
      const result = await client.query(...args);
      const size = Buffer.byteLength(JSON.stringify(result.rows));
      budget.queries++;
      budget.rows += result.rows.length;
      budget.bytes += size;
      budget.largest = Math.max(budget.largest, size);
      if (result.command === 'COMMIT' && afterDiscovery) await afterDiscovery(drizzle(client, { schema }));
      return result;
    } }, { schema });
    const resolved = await resolveExperienceEvidence(db, f.actor, 'project', checks);
    return { budget, resolved };
  } finally { client.release(); }
}

test('experience evidence batches 1 and 12 distinct current documents before and after indexing', async t => {
  const f = await seed();
  const docs = [];
  for (let i = 0; i < 12; i++) docs.push(await document(f, 'Checkout ' + i));
  const checks = docs.map(doc => check(doc.source));
  const comparisons = [];
  for (const mode of ['legacy', 'indexed']) {
    if (mode === 'indexed') await f.db.transaction(tx => reconcileProjectMaterialIndexes(tx, f.project.id));
    const one = await measure(f, checks.slice(0, 1));
    const many = await measure(f, checks);
    assert.equal(one.resolved.size, 1);
    assert.equal(many.resolved.size, 12);
    for (const [i, { evidence }] of checks.entries()) {
      const match = many.resolved.get(evidence);
      assert.deepEqual(match.target, { kind: 'material', sourceKind: 'project', objectCode: docs[i].code, title: 'Checkout ' + i });
      assert.deepEqual(match.observations, [quote]);
      assert.equal(match.version, docs[i].source);
    }
    t.diagnostic(mode + ' 1/12 ' + JSON.stringify([one.budget, many.budget]));
    comparisons.push([one.budget.queries, many.budget.queries]);
  }
  for (const [one, many] of comparisons) {
    assert.equal(many, one);
    assert.ok(many <= 30);
  }
});

test('each authorized original keeps its own quote, conditions and advice across mixed source kinds', async t => {
  const f = await seed();
  const doc = await document(f, 'Native');
  const [requirement] = await f.db.insert(schema.requirementDocuments).values({ ...f.owner, module_key: 'checkout', title: 'Requirements' }).returning();
  const [req] = await f.db.insert(schema.requirementDocumentRevisions).values({
    ...f.revision, document_id: requirement.id, summary: 'Spec', content: body,
  }).returning();
  const architecture = async (content_kind, title) => {
    const [item] = await f.db.insert(schema.architectureDocuments).values({ ...f.owner, title, summary: 'Flow', content_kind }).returning();
    const [revision] = await f.db.insert(schema.architectureDocumentRevisions).values({
      ...f.revision, document_id: item.id, title, content_kind, source_content: quote, notes_markdown: recommendation,
    }).returning();
    return revision.code;
  };
  const asset = async storage_kind => {
    const [item] = await f.db.insert(schema.testAssets).values({ ...f.owner, title: storage_kind, summary: 'Guide', current_revision: 1 }).returning();
    const [revision] = await f.db.insert(schema.testAssetRevisions).values({ ...f.revision, document_id: item.id,
      content_json: JSON.stringify({ title: storage_kind, purpose: 'guide', storage_kind, content: body,
        url: 'https://example.test/guide', git: { commit: 'sample-sha' } }),
    }).returning();
    return revision.code;
  };
  const arch = await architecture('mermaid', 'Flow'), image = await architecture('image', 'Screenshot');
  const guide = await asset('markdown'), file = await asset('file');
  const archived = await document(f, 'Archived'), stale = await document(f, 'Stale'), ambiguous = await document(f, 'Ambiguous');
  const foreign = await insertProject(f.db, { teamId: f.team.id, name: 'Elsewhere' });
  const other = await document(f, 'Other', body, foreign.id);
  await f.db.transaction(tx => reconcileProjectMaterialIndexes(tx, f.project.id));
  await f.db.update(schema.projectDocuments).set({ status: 'archived' }).where(eq(schema.projectDocuments.id, archived.id));
  await f.db.insert(schema.projectDocumentRevisions).values({
    ...f.revision, document_id: stale.id, revision: 2, title: 'Current', content: body,
  });
  await f.db.update(schema.projectDocuments).set({ revision: 2 }).where(eq(schema.projectDocuments.id, stale.id));
  // An otherwise invisible historical revision in another table still makes the citation ambiguous.
  await f.db.insert(schema.requirementDocumentRevisions).values({
    ...f.revision, document_id: requirement.id, revision: 2, code: ambiguous.source, summary: 'Other revision', content: body,
  });

  const valid = [check(doc.source), check(req.code), check(arch), check(guide, 'https://example.test/guide'), check(guide, 'sample-sha')];
  const invalid = [
    check(doc.source, 'Not present'), check(doc.source, quote, { recommendation: 'Unrelated advice' }),
    check(doc.source, quote, { conditions: { ...conditions, version: 'build-4' } }),
    ...[image, file, archived.source, stale.source, ambiguous.source, other.source].map(code => check(code)),
  ];
  const { budget, resolved } = await measure(f, [...valid, ...invalid]);
  t.diagnostic('mixed sources ' + JSON.stringify(budget));
  assert.ok(budget.queries <= 32);
  assert.deepEqual(valid.map(item => resolved.get(item.evidence)?.target?.sourceKind), ['project', 'requirement', 'architecture', 'testing', 'testing']);
  assert.equal(resolved.get(valid[1].evidence).target.title, requirement.title);
  for (const item of invalid) assert.equal(resolved.has(item.evidence), false, item.evidence.source);
  await f.db.update(schema.projects).set({ member_policy: 'private' }).where(eq(schema.projects.id, f.project.id));
  await f.db.delete(schema.members).where(eq(schema.members.principal_id, f.users.reader.id));
  await assert.rejects(measure(f, valid), { code: 'project_forbidden' });
});

test('changed cards, archived documents and replaced revisions cannot lend their quotes to the authorized page', async () => {
  const f = await seed();
  const original = await document(f, 'Original'), renamed = await document(f, 'Renamed');
  const archived = await document(f, 'Archived'), stale = await document(f, 'Stale');
  await f.db.transaction(tx => reconcileProjectMaterialIndexes(tx, f.project.id));
  const checks = [original, renamed, archived, stale].map(doc => check(doc.source));
  // Between readSources and loading the originals the card, visibility or current revision can change.
  const { resolved } = await measure(f, checks, async db => {
    await db.update(schema.projectDocuments).set({ title: 'Changed' }).where(eq(schema.projectDocuments.id, renamed.id));
    await db.update(schema.projectDocuments).set({ status: 'archived' }).where(eq(schema.projectDocuments.id, archived.id));
    await db.insert(schema.projectDocumentRevisions).values({
      ...f.revision, document_id: stale.id, revision: 2, title: 'Current', content: body,
    });
    await db.update(schema.projectDocuments).set({ revision: 2 }).where(eq(schema.projectDocuments.id, stale.id));
  });
  assert.deepEqual(checks.map(item => resolved.has(item.evidence)), [true, false, false, false]);
});

test('evidence reads keep the material body limit and never collect a whole large batch in one result', async t => {
  const f = await seed();
  const prefix = 'x'.repeat(MATERIAL_BODY_LIMIT >> 1);
  const first = await document(f, 'First', prefix + ' ' + body);
  const second = await document(f, 'Second', prefix + ' ' + body);
  const tail = await document(f, 'Outside the limit', prefix + prefix + ' ' + body);
  const checks = [first, second, tail].map(doc => check(doc.source));
  const { budget, resolved } = await measure(f, checks);
  t.diagnostic('large originals ' + JSON.stringify(budget));
  assert.deepEqual(checks.map(item => resolved.has(item.evidence)), [true, true, false]);
  assert.ok(budget.largest < MATERIAL_BODY_LIMIT + 1024);
});
