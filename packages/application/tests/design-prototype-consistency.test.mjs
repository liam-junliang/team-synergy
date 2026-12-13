import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createDesignPrototypeUseCases } from '../dist/index.js';
import { insertFeature, insertProject, insertRequirement, insertRequirementDocument, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);
const { designPrototypes: prototypes, designPrototypeRevisions: versions, designPrototypeRequirements: links } = schema;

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
  const service = createDesignPrototypeUseCases(db);
  const feature = await insertFeature(db, { projectId: project.id, title: 'Product' });
  const requirement = await insertRequirement(db, { featureId: feature.id, title: 'Entry', ownerPrincipalId: users.author.id, legacyCode: 'REQ-ENTRY' });
  const input = { projectCode: project.legacy_code, principalCode: users.author.legacy_code, title: 'Entry point', summary: 'Alpha',
    htmlContent: '<h1>Entry</h1>', notesMarkdown: 'Notes', requirementCodes: [requirement.legacy_code] };
  const saved = success(await service.createPrototype(input));
  const [prototype] = await db.select().from(prototypes).where(eq(prototypes.code, saved.prototype_code));
  const edit = { prototypeCode: prototype.code, principalCode: users.admin.code, title: 'Revised', summary: 'Beta',
    changeSummary: 'Refresh', requirementCodes: [requirement.code] };
  return { db, team, project, users, feature, requirement, service, input, prototype, edit, saved };
}

function observed(db) {
  const statements = [];
  const store = drizzle(db.$client, { schema, logger: { logQuery(query, params) { statements.push({ query, binds: params.length }); } } });
  return { service: createDesignPrototypeUseCases(store), async measure(work) {
    statements.length = 0;
    const data = success(await work());
    return { data, sql: statements.map(row => row.query),
      budget: { queries: statements.length, binds: Math.max(...statements.map(row => row.binds)) } };
  } };
}

test('1/50 prototype summaries include scoped requirements without growing the query or parameter budget', async t => {
  const { db, input, users, prototype, requirement } = await setup();
  const { measure, service } = observed(db);
  const list = (query, status) => measure(() => service.listPrototypes({ ...input, query, status }));
  const first = await list();
  const extra = await db.insert(prototypes).values(Array.from({ length: 49 }, (_, index) => ({
    title: 'Mock ' + index, project_id: prototype.project_id, status: 'ready', summary: 'Group',
    owner_principal_id: index % 2 ? users.author.id : users.admin.id, created_at: prototype.created_at, updated_at: prototype.updated_at,
  }))).returning();
  await db.insert(links).values(extra.map(row => ({ prototype_id: row.id, requirement_id: requirement.id })));
  const last = await list();
  t.diagnostic('1/50 prototype summaries ' + JSON.stringify([first.budget, last.budget]));
  assert.deepEqual(first.budget, last.budget);
  assert.ok(last.budget.queries <= 2);
  assert.doesNotMatch(last.sql.join(' '), /design_prototype_revisions|html_content|file_content_base64|password_hash/);
  assert.deepEqual(last.data.map(row => row.prototype_code), [...extra].reverse().map(row => row.code).concat(prototype.code));
  assert.equal(last.data[0].owner_principal_code, users.admin.code);
  assert.equal(last.data[1].owner_principal_code, users.author.code);
  assert.ok(last.data.every(row => row.linked_requirements[0].requirement_code === requirement.code));
  assert.deepEqual((await list(' ALPHA ', 'draft')).data, first.data);
  assert.deepEqual((await list('alpha', 'ready')).data, []);
});

test('1/50 historical authors and legacy images keep fixed query size and exclude superseded payloads', async t => {
  const { db, prototype, users, saved } = await setup();
  const { measure, service } = observed(db);
  const detail = () => measure(() => service.getPrototype(prototype.code, users.author.legacy_code));
  const first = await detail();
  assert.deepEqual(first.data, saved);
  const creators = await db.insert(schema.users).values(Array.from({ length: 49 }, (_, i) => ({
    account: 'creator' + i, display_name: 'Creator ' + i, created_at: 't0',
  }))).returning();
  await db.insert(versions).values(creators.map((actor, i) => ({
    prototype_id: prototype.id, revision: i + 2, created_by: actor.id, created_at: 't1', change_summary: 'Saved',
    html_content: i === 0 ? '<html><META name="acp-prototype-kind" content="image"><img src="data:image/png;base64,AA=="></html>' : 'HTML ' + i,
    notes_markdown: i === 0 ? ' \t\n ' : 'Details ' + i,
  })));
  await db.update(prototypes).set({ current_revision: 50 }).where(eq(prototypes.id, prototype.id));
  const last = await detail();
  t.diagnostic('1/50 prototype revisions ' + JSON.stringify([first.budget, last.budget]));
  assert.deepEqual(first.budget, last.budget);
  assert.ok(last.budget.queries <= 5);
  assert.doesNotMatch(last.sql.join(' '), /file_content_base64|password_hash/);
  assert.equal(last.data.revisions.length, 50);
  assert.equal(last.data.revisions[0].created_by_user_code, creators.at(-1).code);
  assert.equal(last.data.html_content, 'HTML 48');
  assert.equal(last.data.notes_markdown, 'Details 48');
  assert.equal(last.data.revisions.at(-2).content_kind, 'image');
  assert.equal(last.data.revisions.at(-2).has_notes, false);
  assert.deepEqual(last.data.revisions.at(-1), saved.revisions[0]);
});

test('the database returns only current HTML and notes while preserving history and attachment metadata', async t => {
  const { db, users, prototype, service, edit } = await setup();
  const marker = '<META name="acp-prototype-kind" content="image">';
  const body = 'old-body-'.repeat(32_768);
  const notes = 'old-notes-'.repeat(8_192);
  await db.update(versions).set({ html_content: marker + '<main>' + body + '</main>', notes_markdown: notes })
    .where(eq(versions.prototype_id, prototype.id));
  success(await service.revisePrototype({ ...edit, contentKind: 'file', fileName: 'proof.fig',
    fileContentBase64: Buffer.from(body).toString('base64') }));
  const saved = success(await service.revisePrototype({ ...edit, contentKind: 'html', htmlContent: 'Live', notesMarkdown: 'Current' }));
  const client = await db.$client.connect();
  let bytes = 0;
  try {
    const reader = drizzle({ query: async (...args) => {
      const result = await client.query(...args);
      bytes += Buffer.byteLength(JSON.stringify(result.rows));
      return result;
    } }, { schema });
    const actual = success(await createDesignPrototypeUseCases(reader).getPrototype(prototype.code, users.admin.code));
    assert.deepEqual(actual, saved);
    assert.deepEqual(actual.revisions.map(row => row.content_kind), ['html', 'file', 'image']);
    assert.equal(actual.revisions[1].file_size, body.length);
    assert.equal(actual.revisions[2].has_notes, true);
    t.diagnostic('prototype result row bytes for ' + (body.length * 2 + notes.length) + ' archived bytes: ' + bytes);
    assert.ok(bytes < 4_096);
  } finally {
    client.release();
  }
});

test('mixed public and legacy requirement identifiers resolve once, including same-project cross-feature links', async t => {
  const { db, project, users, requirement, edit } = await setup();
  const feature = await insertFeature(db, { projectId: project.id, title: 'Other feature' });
  const extra = await db.insert(schema.requirements).values(Array.from({ length: 49 }, (_, i) => ({
    feature_id: feature.id, title: 'Req ' + i, owner_principal_id: users.author.id, legacy_code: 'REQ-' + i,
  }))).returning();
  const { measure, service } = observed(db);
  const revise = requirementCodes => measure(() => service.revisePrototype({ ...edit, requirementCodes }));
  const first = await revise(edit.requirementCodes);
  const last = await revise([requirement.legacy_code, ...extra.map(row => row.legacy_code)]);
  t.diagnostic('1/50 linked requirements ' + JSON.stringify([first.budget, last.budget]));
  assert.equal(last.data.linked_requirements.length, 50);
  assert.deepEqual(first.budget, last.budget);
  assert.equal(last.sql.filter(query => /^select.*from "requirements"/is.test(query)).length, 1);
  assert.match(last.sql.at(-1), /^commit/i);
  assert.deepEqual(last.data, success(await service.getPrototype(edit.prototypeCode, users.admin.code)));
  assert.equal((await revise([requirement.code, requirement.legacy_code])).data.linked_requirements.length, 1);
  assert.deepEqual((await revise([])).data.linked_requirements, []);
});

test('links moved to another project disappear from summaries and detail while valid links remain visible', async () => {
  const { db, service, team, users, feature, prototype, project, input, edit } = await setup();
  const other = await insertProject(db, { teamId: team.id, name: 'Private' });
  const validFeature = await insertFeature(db, { projectId: project.id, title: 'Another' });
  const valid = await insertRequirement(db, { featureId: validFeature.id, title: 'Local', ownerPrincipalId: users.author.id });
  await db.insert(links).values({ prototype_id: prototype.id, requirement_id: valid.id });
  await db.update(schema.features).set({ project_id: other.id, title: 'Private title' }).where(eq(schema.features.id, feature.id));
  const list = success(await service.listPrototypes(input));
  const detail = success(await service.getPrototype(prototype.code, users.author.code));
  assert.deepEqual(list[0].linked_requirements.map(link => link.requirement_code), [valid.code]);
  assert.deepEqual(list[0].linked_requirements, detail.linked_requirements);
  assert.equal((await service.revisePrototype(edit)).error?.code, 'design_prototype_requirement_project_mismatch');
});

test('all requirement anchors must resolve to this project, including module-only and document-only scopes', async () => {
  const { db, team, project, users, feature, service, edit } = await setup();
  const other = await insertProject(db, { teamId: team.id, name: 'Other' });
  const [module] = await db.insert(schema.projectModules).values({
    project_id: project.id, name: 'Module', created_at: 't0', updated_at: 't0',
  }).returning();
  const doc = await insertRequirementDocument(db, { projectId: project.id, moduleKey: 'docs', title: 'Doc', ownerPrincipalId: users.author.id });
  const add = scope => insertRequirement(db, { title: 'Scoped', ownerPrincipalId: users.author.id, ...scope });
  const one = await add({ moduleId: module.id });
  const two = await add({ documentId: doc.id });
  const mixed = await add({ featureId: feature.id, moduleId: module.id });
  const input = { ...edit, requirementCodes: [one.code, two.code, mixed.code] };
  assert.equal(success(await service.revisePrototype(input)).linked_requirements.length, 3);
  await db.update(schema.projectModules).set({ project_id: other.id }).where(eq(schema.projectModules.id, module.id));
  assert.equal((await service.revisePrototype({ ...input, requirementCodes: [mixed.code] })).error?.code, 'requirement_project_mismatch');
  assert.deepEqual(success(await service.getPrototype(edit.prototypeCode, users.author.code)).linked_requirements.map(link => link.requirement_code), [two.code]);
  await db.update(schema.requirementDocuments).set({ project_id: other.id }).where(eq(schema.requirementDocuments.id, doc.id));
  assert.deepEqual(success(await service.getPrototype(edit.prototypeCode, users.author.code)).linked_requirements, []);
  assert.equal((await service.revisePrototype({ ...input, requirementCodes: ['MISSING'] })).error?.code, 'requirement_not_found');
});

function overlapProject(project, invoke, change) {
  return fixture.overlap(holder => holder.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', ['project:' + project.id]),
    invoke, async (holder, blocked) => {
      assert.ok(blocked);
      await change(drizzle(holder, { schema }));
    });
}

for (const target of ['account', 'viewer', 'manager', 'author', 'archive', 'project', 'moved requirement', 'new link']) {
  test('prototype write rechecks ' + target + ' after waiting on the project', async () => {
    const { db, team, service, project, users, prototype, feature, input, edit } = await setup();
    const other = await insertProject(db, { teamId: team.id, name: 'Other' });
    const create = target === 'account' || target === 'new link';
    const result = await overlapProject(project, () => create ? service.createPrototype(input)
      : service.revisePrototype({ ...edit, baseRevision: target === 'manager' ? 99 : 1,
        principalCode: target === 'author' ? users.author.code : users.admin.code }),
    async tx => {
      if (target === 'account') await tx.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, users.author.id));
      if (target === 'viewer' || target === 'manager') await tx.update(schema.members).set({ role: target === 'viewer' ? 'viewer' : 'member' })
        .where(eq(schema.members.principal_id, users.admin.id));
      if (target === 'author') await tx.update(prototypes).set({ owner_principal_id: users.reader.id }).where(eq(prototypes.id, prototype.id));
      if (target === 'archive') await tx.update(prototypes).set({ status: 'archived' }).where(eq(prototypes.id, prototype.id));
      if (target === 'project') await tx.update(prototypes).set({ project_id: other.id }).where(eq(prototypes.id, prototype.id));
      if (target === 'moved requirement' || target === 'new link') await tx.update(schema.features)
        .set({ project_id: other.id }).where(eq(schema.features.id, feature.id));
    });
    const code = { account: 'project_forbidden', viewer: 'project_forbidden', manager: 'design_prototype_forbidden',
      author: 'design_prototype_forbidden', archive: 'design_prototype_archived', project: 'design_prototype_not_found',
      'moved requirement': 'design_prototype_requirement_project_mismatch', 'new link': 'design_prototype_requirement_project_mismatch' };
    assert.equal(result.error?.code, code[target], JSON.stringify(result.error));
    assert.deepEqual((await db.select().from(prototypes)).map(item => item.current_revision), [1]);
    assert.equal((await db.select().from(links)).length, 1);
    assert.equal((await db.select().from(versions)).length, 1);
    assert.equal((await db.select().from(schema.auditEvents)).length, 1);
  });
}

test('a waiting edit appends to the latest immutable revision and inherits its content, notes and status', async () => {
  const { db, users, project, prototype, service, edit } = await setup();
  const next = success(await overlapProject(project, () => service.revisePrototype(edit), async tx => {
    await tx.insert(versions).values({ revision: 2, prototype_id: prototype.id, created_by: users.author.id,
      html_content: '<h1>Latest</h1>', notes_markdown: 'Latest', change_summary: 'Parallel', created_at: 't1' });
    await tx.update(prototypes).set({ current_revision: 2, status: 'ready' }).where(eq(prototypes.id, prototype.id));
  }));
  assert.equal(next.current_revision, 3);
  assert.equal(next.html_content, '<h1>Latest</h1>');
  assert.equal(next.notes_markdown, 'Latest');
  assert.equal(next.status, 'ready');
  assert.deepEqual(next.revisions.map(row => row.revision), [3, 2, 1]);
  assert.deepEqual(next, success(await service.getPrototype(prototype.code, users.admin.code)));
  const [audit] = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'design_prototype.revised'));
  assert.equal(audit.base_snapshot, 2);
});

test('optional base revision rejects invalid or stale saves without mutating the head, links, history or audit', async () => {
  const { db, service, edit, prototype, users, saved } = await setup();
  for (const baseRevision of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
    assert.equal((await service.revisePrototype({ ...edit, baseRevision })).error?.code, 'design_prototype_revision_invalid');
  }
  const next = success(await service.revisePrototype({ ...edit, baseRevision: 1 }));
  const stale = await service.revisePrototype({ ...edit, baseRevision: 1, requirementCodes: [], notesMarkdown: 'Overwrite' });
  assert.equal(stale.error?.code, 'design_prototype_revision_conflict');
  assert.equal(next.current_revision, 2);
  assert.deepEqual(next.linked_requirements, saved.linked_requirements);
  assert.deepEqual(next, success(await service.getPrototype(prototype.code, users.admin.code)));
  assert.equal((await db.select().from(schema.auditEvents)).length, 2);
});

test('a supplied base revision is compared only after waiting on the latest prototype', async () => {
  const { service, project, prototype, users, edit } = await setup();
  const result = await overlapProject(project, () => service.revisePrototype({ ...edit, baseRevision: 1 }), async tx => {
    await tx.insert(versions).values({ revision: 2, prototype_id: prototype.id, created_by: users.author.id,
      html_content: '<h1>Latest</h1>', change_summary: 'Parallel', created_at: 't1' });
    await tx.update(prototypes).set({ current_revision: 2 }).where(eq(prototypes.id, prototype.id));
  });
  assert.equal(result.error?.code, 'design_prototype_revision_conflict');
  assert.equal(success(await service.getPrototype(prototype.code, users.author.code)).current_revision, 2);
});

test('prototype header, access and revision metadata come from the same snapshot', async () => {
  const { users, prototype, service, saved } = await setup();
  const read = () => service.getPrototype(prototype.code, users.author.code);
  const result = await fixture.overlap(holder => holder.query('lock table design_prototype_revisions in access exclusive mode'), read,
    async (holder, blocked) => {
      assert.ok(blocked);
      const tx = drizzle(holder, { schema });
      await tx.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, users.author.id));
      await tx.insert(versions).values({ revision: 2, prototype_id: prototype.id, created_by: users.admin.id,
        html_content: '<h1>Later</h1>', change_summary: 'Parallel', created_at: 't1' });
      await tx.update(prototypes).set({ current_revision: 2, status: 'ready' }).where(eq(prototypes.id, prototype.id));
    });
  assert.deepEqual(success(result), saved);
  assert.equal((await read()).error?.code, 'user_not_found');
});
