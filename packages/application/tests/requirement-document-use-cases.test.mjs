import { test } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createRequirementDocumentUseCases, createRequirementUseCases } from '../dist/index.js';
import { intakeHash, intakeTargets } from '../dist/intake-targets.js';
import { addProjectMember, insertFeature, insertProject, insertRequirement, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

async function seededDb() {
  const db = fixture.db;
  const seeded = await seedWorkspaceProject(db, {
    teamLegacyCode: 'TEAM-DOCS',
    teamName: 'Docs Team',
    projectLegacyCode: 'PROJECT-DOCS',
    projectName: 'docs',
    users: [
      { key: 'author', legacyCode: 'author', account: 'author', displayName: 'Author', teamRole: 'member', projectRole: 'member' },
      { key: 'owner', legacyCode: 'owner', account: 'owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
    ],
  });

  // Module administration is separate from authoring documents.
  await db.insert(schema.projectModules).values(["AUTH","ARCHIVED","TASK","GENERAL","PRIVATE"].map(name => ({ project_id: seeded.project.id, name, status: 'active', created_at: 't0', updated_at: 't0' })));  const feature = await insertFeature(db, { legacyCode: 'FEATURE-AUTH', projectId: seeded.project.id, title: '身份模块', status: 'active' });
  return { db, ...seeded, feature };
}

async function seededLibrary() {
  const ctx = await seededDb();
  const { db, project, users } = ctx;
  const modules = await db.select().from(schema.projectModules).where(eq(schema.projectModules.project_id, project.id)).orderBy(schema.projectModules.id);
  const authors = [users.author, users.owner];
  const revision = (doc, number) => ({ document_id: doc.id, revision: number, summary: 'Summary ' + number,
    keywords: '["one","ONE","two"]', content: '# Original ' + number, change_summary: 'Change ' + number,
    created_by: authors[(number - 1) % authors.length].id, created_at: 't' + number });
  const add = async (start, size) => {
    const rows = Array.from({ length: size }, (_, i) => i + start).map(i => ({
      title: 'Guide ' + i, module_key: modules[i % modules.length].name, module_id: modules[i % modules.length].id,
      owner_principal_id: authors[i % authors.length].id, project_id: project.id, created_at: 't0', updated_at: 't0',
    }));
    const documents = await db.insert(schema.requirementDocuments).values(rows).returning();
    await db.insert(schema.requirementDocumentRevisions).values(documents.map(doc => revision(doc, 1)));
    return documents;
  };
  const [document] = await add(0, 1);
  return { ...ctx, modules, authors, document, add, revision };
}

test('document library SQL stays bounded with 50 documents and history entries and returns the correct authors and versions', async t => {
  const { db, project, users, authors, modules, document, add, revision } = await seededLibrary();
  const statements = [];
  const api = createRequirementDocumentUseCases(drizzle(db.$client, { schema, logger: { logQuery: query => statements.push(query) } }));
  const params = { projectCode: project.code, principalCode: users.author.code };
  const measure = async action => {
    statements.length = 0;
    const result = await action();
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return { data: result.data, queries: statements.filter(query => !/^(?:begin|commit)/i.test(query)) };
  };
  const list = () => measure(() => api.listDocuments(params));
  const detail = () => measure(() => api.getDocument(document.code, params.principalCode));
  const singleList = await list(), singleDetail = await detail();
  await add(1, 49);
  await db.insert(schema.requirementDocumentRevisions).values(Array.from({ length: 49 }, (_, i) => revision(document, i + 2)));
  await db.update(schema.requirementDocuments).set({ current_revision: 49 }).where(eq(schema.requirementDocuments.id, document.id));
  const moreList = await list(), moreDetail = await detail();
  t.diagnostic(`Document SQL: list 1=${singleList.queries.length}, 50=${moreList.queries.length}, detail 1=${singleDetail.queries.length}, 50=${moreDetail.queries.length}`);
  assert.equal(moreList.data.length, 50);
  for (const row of moreList.data) {
    const i = Number(row.title.split(' ')[1]);
    assert.equal(row.project_code, project.code);
    assert.equal(row.owner_principal_code, authors[i % authors.length].code);
    assert.equal(row.module_code, modules[i % modules.length].code);
    assert.deepEqual(row.keywords, ['one', 'two']);
    assert.equal(row.summary, i === 0 ? 'Summary 49' : 'Summary 1');
  }
  assert.equal(moreDetail.data.revisions.length, 50);
  assert.equal(moreDetail.data.content, '# Original 49', 'the document head is authoritative, even when a higher revision exists');
  for (const [index, item] of moreDetail.data.revisions.entries()) {
    assert.equal(item.revision, 50 - index);
    assert.equal(item.created_by_user_code, authors[(item.revision - 1) % authors.length].code);
    assert.equal(item.content, '# Original ' + item.revision);
  }
  for (const moduleIdentifier of [modules[0].code, modules[0].name.toLowerCase()]) {
    const results = await api.listDocuments({ ...params, moduleIdentifier, query: 'original 49', state: 'active' });
    assert.deepEqual(results.data.map(row => row.document_code), [document.code]);
  }
  assert.equal(moreList.queries.length, singleList.queries.length);
  assert.equal(moreDetail.queries.length, singleDetail.queries.length);
  assert.ok(moreList.queries.length <= 5 && moreDetail.queries.length <= 6);
  assert.ok(moreList.queries.every(sql => !sql.includes('"content"')), 'unfiltered lists must not transfer document bodies');
});

for (const operation of ['list', 'detail']) {
  test(`document ${operation} cannot mix access with a later revision after the reader is suspended`, async () => {
    const { project, users, document, revision } = await seededLibrary();
    const api = createRequirementDocumentUseCases(fixture.db);
    const read = () => operation === 'list'
      ? api.listDocuments({ projectCode: project.code, principalCode: users.author.code })
      : api.getDocument(document.code, users.author.code);
    const before = await fixture.overlap(
      writer => writer.query('lock table requirement_document_revisions in access exclusive mode'), read,
      async (writer, blocked) => {
        assert.ok(blocked);
        const next = revision(document, 2);
        await writer.query("update users set status='disabled' where id=$1", [users.author.id]);
        await writer.query("update requirement_documents set current_revision=2,title='New title' where id=$1", [document.id]);
        await writer.query(`insert into requirement_document_revisions(document_id,revision,summary,content,change_summary,created_by,created_at)
          values ($1,2,$2,$3,$4,$5,$6)`, [document.id, next.summary, next.content, next.change_summary, next.created_by, next.created_at]);
      });
    assert.equal(before.ok, true, JSON.stringify(before.error));
    const row = operation === 'list' ? before.data[0] : before.data;
    assert.equal(row.title, 'Guide 0');
    assert.equal(row.current_revision, 1);
    assert.equal(row.summary, 'Summary 1');
    if (operation === 'detail') assert.deepEqual(row.revisions.map(rev => rev.revision), [1]);
    assert.equal((await read()).error?.code, 'user_not_found');
  });
}

test('document detail only resolves inside the expected project, with legacy unscoped reads preserved', async () => {
  const { db, team, users, document, project } = await seededLibrary();
  const other = await insertProject(db, { teamId: team.id, name: 'Another authorized project' });
  await addProjectMember(db, { projectId: other.id, principalId: users.owner.id, displayName: users.owner.display_name, role: 'member' });
  const api = createRequirementDocumentUseCases(db);
  const read = scope => api.getDocument(document.code, users.owner.code, scope);
  assert.deepEqual(await read(project.code), await read());
  const denied = await read(other.code);
  assert.equal(denied.error?.code, 'requirement_document_not_found');
  assert.equal(denied.data, undefined);
});

test('a pinned document read filters revisions in SQL and never substitutes a missing, future or inconsistent version', async t => {
  const { db, project, users, document, revision } = await seededLibrary();
  // Keep 50 rows but deliberately omit revision 6 and include records beyond the published head.
  const history = Array.from({ length: 49 }, (_, index) => revision(document, index < 4 ? index + 2 : index + 3));
  await db.insert(schema.requirementDocumentRevisions).values(history);
  const setHead = number => db.update(schema.requirementDocuments).set({ current_revision: number })
    .where(eq(schema.requirementDocuments.id, document.id));
  await setHead(49);
  const queries = [];
  const api = createRequirementDocumentUseCases(drizzle(db.$client, { schema, logger: { logQuery: sql => queries.push(sql) } }));
  const read = number => api.getDocument(document.code, users.owner.code, project.code, number);
  const result = await read(3);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const data = result.data;
  const business = queries.filter(query => !/^(?:begin|commit)/i.test(query));
  t.diagnostic(`Single revision business SQL across 50 revisions: ${business.length}`);
  assert.ok(business.length <= 6);
  assert.ok(business.some(query => query.includes('"content"') && /"requirement_document_revisions"\."revision" = \$\d+/.test(query)));
  assert.equal(data.selected_revision, 3);
  assert.equal(data.current_revision, 49);
  assert.equal(data.content, '# Original 3');
  assert.equal(data.can_edit, false);
  assert.deepEqual(data.revisions.map(row => row.revision), [3]);
  assert.equal((await read(49)).data.can_edit, false);
  for (const invalid of [0, -1, 1.2, Number.NaN, 2147483648, '3', null]) {
    assert.equal((await read(invalid)).error?.code, 'validation_failed');
  }
  assert.equal((await read(6)).error?.code, 'requirement_document_revision_not_found');
  assert.equal((await read(50)).error?.code, 'requirement_document_revision_not_found');
  await setHead(52);
  assert.equal((await read(3)).error?.code, 'requirement_document_revision_not_found');
  assert.equal((await read()).error?.code, 'requirement_document_revision_not_found');
});

test('unmapped legacy documents keep their module key and never substitute a different head revision', async () => {
  const { db, project, users, document } = await seededLibrary();
  const api = createRequirementDocumentUseCases(db);
  await db.update(schema.requirementDocuments).set({ legacy_code: 'LEGACY-GUIDE', module_id: null, module_key: 'LEGACY' })
    .where(eq(schema.requirementDocuments.id, document.id));
  const list = () => api.listDocuments({ projectCode: project.legacy_code, principalCode: users.author.code, moduleIdentifier: 'LEGACY' });
  const detail = () => api.getDocument('LEGACY-GUIDE', users.author.code, project.code);
  const [row] = (await list()).data;
  assert.equal(row.module_code, null);
  assert.equal(row.module_key, 'LEGACY');
  assert.equal((await detail()).data.document_code, document.code);
  await db.update(schema.requirementDocuments).set({ current_revision: 2 }).where(eq(schema.requirementDocuments.id, document.id));
  assert.deepEqual((await list()).data, []);
  assert.equal((await detail()).error.code, 'requirement_document_revision_not_found');
  const edit = await api.reviseDocument({ documentCode: document.code, principalCode: users.owner.code, baseRevision: 2,
    title: 'Missing version', summary: 'Scope', content: 'Details', changeSummary: 'Adjust scope' });
  assert.equal(edit.error?.code, 'requirement_document_revision_not_found');
  assert.equal((await db.select().from(schema.requirementDocumentRevisions)).length, 1);
  assert.equal((await db.select().from(schema.projectModules).where(eq(schema.projectModules.name, 'LEGACY'))).length, 0);
});

test('0080 keeps frozen intake fingerprints valid for unchanged legacy documents', async () => {
  const { db, project, users, document } = await seededLibrary();
  const fingerprint = async () => (await intakeTargets(db, project.id))
    .find(row => row.target.kind === 'requirement_document' && row.target.code === document.code).target.fingerprint;
  const [old] = await db.select().from(schema.requirementDocumentRevisions);
  assert.equal(old.title, null);
  const legacy = { ...old };
  delete legacy.title;
  const before = intakeHash({ header: document, revision: legacy });
  assert.equal(await fingerprint(), before);

  const edit = await createRequirementDocumentUseCases(db).reviseDocument({ documentCode: document.code, principalCode: users.author.code,
    title: 'Captured title', summary: 'Scope', content: 'Details', changeSummary: 'Rename', baseRevision: 1 });
  assert.equal(edit.ok, true, JSON.stringify(edit.error));
  const [header] = await db.select().from(schema.requirementDocuments);
  const [revision] = await db.select().from(schema.requirementDocumentRevisions).where(eq(schema.requirementDocumentRevisions.revision, 2));
  const after = await fingerprint();
  assert.notEqual(after, before);
  assert.equal(after, intakeHash({ header, revision }));
});

test('legacy document titles are recorded only for a known head, never inferred for older revisions', async () => {
  const { db, users, document, revision } = await seededLibrary();
  const docs = createRequirementDocumentUseCases(db);
  await db.insert(schema.requirementDocumentRevisions).values(revision(document, 2));
  await db.update(schema.requirementDocuments).set({ title: 'Known second title', current_revision: 2 })
    .where(eq(schema.requirementDocuments.id, document.id));
  const read = () => docs.getDocument(document.code, users.author.code);
  const before = await read();
  assert.deepEqual(before.data.revisions.map(item => item.title), ['Known second title', undefined]);
  const result = await docs.reviseDocument({ documentCode: document.code, principalCode: users.author.code,
    title: 'Third title', summary: 'Third summary', content: 'Third body', changeSummary: 'Rename', baseRevision: 2 });
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = await read();
  assert.deepEqual(after.data.revisions.map(item => item.title), ['Third title', 'Known second title', undefined]);
  assert.deepEqual(after.data.revisions.slice(1), before.data.revisions);

  const updates = [];
  const observed = createRequirementDocumentUseCases(drizzle(db.$client, { schema, logger: {
    logQuery: query => { if (/^update "requirement_document_revisions"/i.test(query)) updates.push(query); },
  } }));
  const next = await observed.reviseDocument({ documentCode: document.code, principalCode: users.author.code,
    title: 'Fourth title', summary: 'Scope', content: 'Details', changeSummary: 'Clarify scope', baseRevision: 3 });
  assert.equal(next.ok, true, JSON.stringify(next.error));
  assert.deepEqual(updates, []);
});

test('one requirement document edit wins a shared revision and stale retries leave no module or audit side effects', async () => {
  const { db, users, document } = await seededLibrary();
  const docs = createRequirementDocumentUseCases(db);
  const change = { documentCode: document.code, principalCode: users.owner.code,
    summary: 'Scope', content: 'Revised content', changeSummary: 'Rename', baseRevision: 1 };
  const results = await Promise.all(['Left', 'Right'].map(title => docs.reviseDocument({ ...change, title })));
  assert.equal(results.filter(result => result.ok).length, 1, JSON.stringify(results));
  assert.equal(results.find(result => !result.ok).error.code, 'requirement_document_revision_conflict');
  const retry = await docs.reviseDocument({ ...change, title: 'Stale', moduleKey: 'UNEXPECTED' });
  assert.equal(retry.error?.code, 'requirement_document_revision_conflict');
  const detail = (await docs.getDocument(document.code, users.owner.code)).data;
  assert.equal(detail.title, results.find(result => result.ok).data.title);
  assert.deepEqual(detail.revisions.map(row => row.title), [detail.title, document.title]);
  assert.equal((await db.select().from(schema.projectModules).where(eq(schema.projectModules.name, 'UNEXPECTED'))).length, 0);
  assert.equal((await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'requirement_document.revised'))).length, 1);
});

test('requirement edits recheck writer access after a concurrent project change even without an explicit base', async () => {
  const { db, project, users, document } = await seededLibrary();
  const docs = createRequirementDocumentUseCases(db);
  const result = await fixture.overlap(
    holder => holder.query("select pg_advisory_xact_lock(hashtext('project:' || $1::text)::bigint)", [project.id]),
    () => docs.reviseDocument({ documentCode: document.code, principalCode: users.author.code,
      title: 'Blocked', summary: 'Blocked', content: 'Blocked', changeSummary: 'Blocked' }),
    async (holder, blocked) => {
      assert.ok(blocked);
      await holder.query("update users set status='disabled' where id=$1", [users.author.id]);
    });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.error.code, /forbidden|user_not_found/);
  assert.equal((await docs.getDocument(document.code, users.owner.code)).data.current_revision, 1);
});

test('rejected requirement document creation never leaves a compatibility module behind', async () => {
  const { db, users, project } = await seededDb();
  const result = await createRequirementDocumentUseCases(db).createDocument({ projectCode: project.code,
    principalCode: users.owner.code, moduleKey: 'NO-DOCUMENT', title: '', content: 'Body' });
  assert.equal(result.error?.code, 'requirement_document_title_required');
  assert.equal((await db.select().from(schema.projectModules).where(eq(schema.projectModules.name, 'NO-DOCUMENT'))).length, 0);
});

test('compatibility module creation uses the same audited writer on create and revision', async () => {
  const { db, users, project } = await seededDb();
  const docs = createRequirementDocumentUseCases(db);
  const input = { projectCode: project.code, principalCode: users.owner.code,
    moduleKey: 'new-team', title: 'Planning', summary: 'Scope', content: 'First body' };
  const created = await docs.createDocument(input);
  assert.equal(created.ok, true, JSON.stringify(created));
  const updated = await docs.reviseDocument({ ...input, documentCode: created.data.document_code, moduleKey: 'new-scope',
    baseRevision: 1, title: 'Delivery', changeSummary: 'Move' });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.deepEqual([created.data.module_name, updated.data.module_name], ['NEW-TEAM', 'NEW-SCOPE']);
  const events = await db.select({ action: schema.auditEvents.action }).from(schema.auditEvents).orderBy(schema.auditEvents.id);
  assert.deepEqual(events.map(event => event.action), ['project_module.created', 'requirement_document.created',
    'project_module.created', 'requirement_document.revised']);
});

test('legacy requirement edits lose a concurrent race cleanly before resolving a new module', async () => {
  const { db, project, users, document } = await seededLibrary();
  const docs = createRequirementDocumentUseCases(db);
  const pending = await fixture.overlap(
    holder => holder.query("select pg_advisory_xact_lock(hashtext('project:' || $1::text)::bigint)", [project.id]),
    () => docs.reviseDocument({ documentCode: document.code, principalCode: users.owner.code,
      moduleKey: 'LOST', title: 'Legacy edit', summary: 'Body', content: 'Body', changeSummary: 'Revise' }),
    async (holder, blocked) => {
      assert.ok(blocked);
      await holder.query(`insert into requirement_document_revisions (document_id,revision,title,summary,content,change_summary,created_by,created_at)
        values ($1,2,'Saved','Scope','Body','First edit',$2,'t1')`, [document.id, users.author.id]);
      await holder.query("update requirement_documents set current_revision=2,title='Saved' where id=$1", [document.id]);
    });
  assert.equal(pending.error?.code, 'requirement_document_revision_conflict');
  assert.equal((await db.select().from(schema.projectModules).where(eq(schema.projectModules.name, 'LOST'))).length, 0);
});

test('document projection excludes foreign modules and links even when the reader can access both projects', async () => {
  const { db, team, users, document, feature, project } = await seededLibrary();
  const other = await insertProject(db, { teamId: team.id, name: 'Other' });
  await addProjectMember(db, { projectId: other.id, principalId: users.owner.id, displayName: users.owner.display_name, role: 'member' });
  const [foreignModule] = await db.insert(schema.projectModules).values({ project_id: other.id, name: 'Foreign module',
    status: 'active', created_at: 't0', updated_at: 't0' }).returning();
  const foreignFeature = await insertFeature(db, { projectId: other.id, title: 'Other project' });
  await db.update(schema.requirementDocuments).set({ module_id: foreignModule.id }).where(eq(schema.requirementDocuments.id, document.id));
  const create = (title, featureId, moduleId) => insertRequirement(db, {
    title, featureId, moduleId, ownerPrincipalId: users.owner.id, documentId: document.id,
  });
  const local = await create('Local', feature.id);
  await create('Foreign feature', foreignFeature.id);
  await create('Foreign module link', feature.id, foreignModule.id);
  const api = createRequirementDocumentUseCases(db);
  const list = await api.listDocuments({ projectCode: project.code, principalCode: users.owner.code });
  const detail = await api.getDocument(document.code, users.owner.code);
  assert.equal(list.data[0].module_code, null);
  assert.equal(detail.data.module_name, null);
  assert.deepEqual(detail.data.linked_requirements.map(row => row.requirement_code), [local.code]);
});

test('需求文档：项目成员按模块创建，摘要/关键词/目录支持快速查阅', async () => {
  const ctx = await seededDb();
  const uc = createRequirementDocumentUseCases(ctx.db);
  const created = await uc.createDocument({
    projectCode: ctx.project.code,
    moduleKey: 'AUTH',
    title: '账号与权限需求说明',
    summary: '覆盖账号登录、首次改密和权限边界。',
    content: '# 账号与权限\n\n## 背景\n\n统一身份。\n\n## 业务规则\n\n- 登录使用账号。',
    keywords: ['登录', '账号', '权限', '登录'],
    principalCode: ctx.users.author.code,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.data.state, 'active');
  assert.deepEqual(created.data.keywords, ['登录', '账号', '权限']);

  const index = await uc.listDocuments({ projectCode: ctx.project.code, principalCode: ctx.users.author.code, query: '首次改密' });
  assert.equal(index.ok, true, JSON.stringify(index));
  assert.deepEqual(index.data.map((item) => item.document_code), [created.data.document_code]);

  const detail = await uc.getDocument(created.data.document_code, ctx.users.author.code);
  assert.equal(detail.ok, true, JSON.stringify(detail));
  assert.deepEqual(detail.data.outline.map((item) => item.title), ['账号与权限', '背景', '业务规则']);
  assert.equal(detail.data.can_edit, true);
  assert.equal('available_transitions' in detail.data, false);
});

test('归档项目的需求文档保持可读，所有原始写入口拒绝修改且不改变版本', async () => {
  const ctx = await seededDb();
  const uc = createRequirementDocumentUseCases(ctx.db);
  const input = { projectCode: ctx.project.code, principalCode: ctx.users.author.code, moduleKey: 'ARCHIVED',
    title: '保留需求', summary: '摘要', content: '# 原正文' };
  const created = await uc.createDocument(input);
  assert.equal(created.ok, true, JSON.stringify(created));
  const original = await uc.getDocument(created.data.document_code, ctx.users.author.code);
  await ctx.db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, ctx.project.id));
  for (const principalCode of [ctx.users.author.code, ctx.users.owner.code]) {
    const detail = await uc.getDocument(created.data.document_code, principalCode);
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.data.can_edit, false);
    assert.deepEqual(detail.data.revisions, original.data.revisions);
    assert.equal(detail.data.content, original.data.content);
    const create = await uc.createDocument({ ...input, principalCode, moduleKey: 'MUST-NOT-BE-CREATED' });
    assert.equal(create.error.code, 'project_archived');
    const revise = await uc.reviseDocument({ ...input, principalCode, documentCode: created.data.document_code,
      content: '# 不能覆盖', changeSummary: '不允许', moduleKey: 'MUST-NOT-BE-CREATED' });
    assert.equal(revise.error.code, 'project_archived');
  }
  const listed = await uc.listDocuments({ projectCode: ctx.project.code, principalCode: ctx.users.author.code });
  assert.equal(listed.data.length, 1);
  assert.equal(listed.data[0].current_revision, 1);
  assert.equal((await ctx.db.select().from(schema.projectModules).where(eq(schema.projectModules.name, 'MUST-NOT-BE-CREATED'))).length, 0);
});

test('需求文档：修订不可变，结构化 REQ 条目可链接回来源文档', async () => {
  const ctx = await seededDb();
  const docs = createRequirementDocumentUseCases(ctx.db);
  const created = await docs.createDocument({
    projectCode: ctx.project.code,
    moduleKey: 'TASK',
    title: '任务闭环',
    summary: '任务领取到交付。',
    content: '# 任务闭环\n\n## 状态\n\n草稿。',
    principalCode: ctx.users.author.code,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const revised = await docs.reviseDocument({
    documentCode: created.data.document_code,
    moduleKey: 'TASK',
    title: '任务闭环需求说明',
    summary: '任务领取、执行和验收闭环。',
    content: '# 任务闭环\n\n## 状态\n\n完整闭环。',
    keywords: ['任务', '验收'],
    changeSummary: '补充验收边界',
    principalCode: ctx.users.author.code,
  });
  assert.equal(revised.ok, true, JSON.stringify(revised));
  assert.equal(revised.data.current_revision, 2);

  const requirement = await createRequirementUseCases(ctx.db).createRequirement({
    featureCode: ctx.feature.code,
    documentCode: created.data.document_code,
    title: '任务领取',
    body: '成员领取自己的任务。',
    principalCode: ctx.users.author.code,
  });
  assert.equal(requirement.ok, true, JSON.stringify(requirement));
  assert.equal(requirement.data.document_code, created.data.document_code);

  const detail = await docs.getDocument(created.data.document_code, ctx.users.owner.code);
  assert.equal(detail.ok, true, JSON.stringify(detail));
  assert.deepEqual(detail.data.revisions.map((item) => item.revision), [2, 1]);
  assert.equal(detail.data.revisions[1].content.includes('草稿'), true);
  assert.deepEqual(detail.data.linked_requirements.map((item) => item.requirement_code), [requirement.data.requirement_code]);
});

test('需求文档协作：上传后立即可读，作者和项目 Owner 可持续修订', async () => {
  const ctx = await seededDb();
  const uc = createRequirementDocumentUseCases(ctx.db);
  const created = await uc.createDocument({
    projectCode: ctx.project.code,
    moduleKey: 'GENERAL',
    title: '生命周期',
    summary: '验证文档治理。',
    content: '# 生命周期\n\n## 规则\n\n按 Revision 管理。',
    principalCode: ctx.users.author.code,
  });
  assert.equal(created.ok, true, JSON.stringify(created));

  const revised = await uc.reviseDocument({
    documentCode: created.data.document_code,
    moduleKey: 'GENERAL',
    title: '协作文档 v2',
    summary: '验证直接协作修订。',
    content: '# 协作文档\n\n## 规则\n\n上传后直接共享。',
    changeSummary: '补充共享规则',
    principalCode: ctx.users.author.code,
  });
  assert.equal(revised.ok, true, JSON.stringify(revised));
  assert.equal(revised.data.current_revision, 2);
  const ownerRevision = await uc.reviseDocument({
    documentCode: created.data.document_code,
    moduleKey: 'GENERAL',
    title: '协作文档 v3',
    summary: 'Owner 可协助维护。',
    content: '# 协作文档\n\n## 规则\n\n保留版本历史。',
    changeSummary: 'Owner 补充版本规则',
    principalCode: ctx.users.owner.code,
  });
  assert.equal(ownerRevision.ok, true, JSON.stringify(ownerRevision));
  assert.equal(ownerRevision.data.current_revision, 3);

  const [documentRow] = await ctx.db.select().from(schema.requirementDocuments).where(eq(schema.requirementDocuments.code, created.data.document_code)).limit(1);
  const audits = await ctx.db.select().from(schema.auditEvents).where(and(
    eq(schema.auditEvents.entity_type, 'requirement_document'),
    eq(schema.auditEvents.entity_id, documentRow.id),
  ));
  assert.deepEqual(audits.map((item) => item.action), [
    'requirement_document.created',
    'requirement_document.revised',
    'requirement_document.revised',
  ]);
});

test('需求文档：非项目成员不能列出或读取', async () => {
  const ctx = await seededDb();
  const uc = createRequirementDocumentUseCases(ctx.db);
  const created = await uc.createDocument({
    projectCode: ctx.project.code,
    moduleKey: 'PRIVATE',
    title: '内部文档',
    summary: '仅项目成员可见。',
    content: '# 内部',
    principalCode: ctx.users.author.code,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const list = await uc.listDocuments({ projectCode: ctx.project.code, principalCode: '00000000000000000000' });
  assert.equal(list.ok, false);
  assert.equal(list.error.code, 'user_not_found');
  const detail = await uc.getDocument(created.data.document_code, '00000000000000000000');
  assert.equal(detail.ok, false);
  assert.equal(detail.error.code, 'user_not_found');
});
