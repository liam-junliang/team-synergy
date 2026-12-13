import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRequirementCollaborationUseCases,
  createRequirementDocumentUseCases,
} from '../dist/index.js';
import { insertProject, insertRequirementDocument, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

async function seededDb() {
  const db = fixture.db;
  const seeded = await seedWorkspaceProject(db, {
    teamLegacyCode: 'TEAM-DISCOVERY',
    teamName: 'Discovery Team',
    projectLegacyCode: 'PROJECT-DISCOVERY',
    projectName: 'discovery',
    users: [
      { key: 'author', legacyCode: 'discovery-author', account: 'discovery-author', displayName: 'Author', teamRole: 'member', projectRole: 'member' },
      { key: 'owner', legacyCode: 'discovery-owner', account: 'discovery-owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
    ],
  });

  // Module administration is separate from authoring documents.
  await db.insert(schema.projectModules).values(["GENERAL"].map(name => ({ project_id: seeded.project.id, name, status: 'active', created_at: 't0', updated_at: 't0' })));  return { db, ...seeded };
}

test('topic summaries and their decision stay consistent with a bounded read count (1 and 50 topics)', async t => {
  const { db, project, users } = await seededDb();
  const statements = [];
  const uc = createRequirementCollaborationUseCases(drizzle(db.$client, { schema, logger: { logQuery: sql => statements.push(sql) } }));
  const projectId = project.id, user = users.author.id;
  const [idea] = await db.insert(schema.requirementIdeas).values({ project_id: projectId, title: 'One',
    created_by: user, created_at: 't0', updated_at: 't0' }).returning();
  const document = await insertRequirementDocument(db, { projectId, moduleKey: 'GENERAL', title: 'Rule', ownerPrincipalId: user });
  async function add(size) {
    const topics = await db.insert(schema.requirementTopics).values(Array.from({ length: size }, (_, i) => ({
      project_id: projectId, title: 'Topic ' + i, status: 'decided', created_by: user, created_at: 't0', updated_at: 't1',
    }))).returning();
    await db.insert(schema.requirementTopicIdeas).values(topics.map(row => ({ topic_id: row.id, idea_id: idea.id, created_at: 't0' })));
    await db.insert(schema.requirementTopicDocuments).values(topics.map(row => ({ topic_id: row.id, document_id: document.id, created_at: 't0' })));
    await db.insert(schema.requirementTopicEntries).values(topics.flatMap(row =>
      ['First', 'Latest', 'Withdrawn', 'Comment'].map(content => ({ topic_id: row.id, author_principal_id: user,
        entry_type: content === 'Comment' ? 'comment' : 'decision', created_at: 't1', content,
        ...(content === 'Withdrawn' && { withdrawn_at: 't2', withdrawn_by: user }),
      }))));
    return topics[0];
  }
  const params = { projectCode: project.code, principalCode: users.author.code };
  const first = await add(1);
  const measure = async invoke => {
    statements.length = 0;
    const result = await invoke();
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return { queries: statements.filter(sql => !/^(begin|commit)/i.test(sql)).length, data: result.data };
  };
  const one = await measure(() => uc.listTopics(params));
  await add(49);
  const many = await measure(() => uc.listTopics(params));
  const detail = await measure(() => uc.getTopic(first.code, params.principalCode, project.code));
  t.diagnostic(`Topic business SQL: 1=${one.queries}, 50=${many.queries}, detail=${detail.queries}`);
  assert.equal(many.queries, one.queries);
  assert.ok(many.queries <= 5 && detail.queries <= 10);
  assert.equal(many.data.length, 50);
  assert.equal(detail.data.project_code, project.code);
  assert.equal(detail.data.ideas[0].topic_count, 50);
  for (const row of [one.data[0], ...many.data, detail.data]) {
    assert.equal(row.current_decision.content, 'Latest');
    assert.deepEqual([row.entry_count, row.idea_count, row.document_count], [4, 1, 1]);
  }
  assert.deepEqual(one.data[0].current_decision, detail.data.current_decision);
  assert.equal(detail.data.entries.find(entry => entry.withdrawn_at).content, '');
  const filtered = await uc.listTopics({ ...params, query: 'Topic 47', status: 'decided' });
  assert.equal(filtered.data.length, 1);
  assert.deepEqual((await uc.listTopics({ ...params, status: 'archived' })).data, []);
});

test('topic detail checks the expected project and only returns its linked ideas and documents', async () => {
  const { db, project, users, team } = await seededDb();
  const api = createRequirementCollaborationUseCases(db);
  const principalCode = users.owner.code;
  const other = await insertProject(db, { teamId: team.id, name: 'Unrelated project' });
  const [topic] = await db.insert(schema.requirementTopics).values({ project_id: project.id, title: 'My topic',
    created_by: users.owner.id, created_at: 't0', updated_at: 't0' }).returning();
  const [idea] = await db.insert(schema.requirementIdeas).values({ project_id: other.id, title: 'Unrelated idea',
    created_by: users.owner.id, created_at: 't0', updated_at: 't0' }).returning();
  const doc = await insertRequirementDocument(db, { projectId: other.id, moduleKey: 'GENERAL', title: 'Unrelated document',
    ownerPrincipalId: users.owner.id });
  await db.insert(schema.requirementTopicIdeas).values({ topic_id: topic.id, idea_id: idea.id, created_at: 't0' });
  await db.insert(schema.requirementTopicDocuments).values({ topic_id: topic.id, document_id: doc.id, created_at: 't0' });
  const denied = await api.getTopic(topic.code, principalCode, other.code);
  assert.equal(denied.error?.code, 'requirement_topic_not_found');
  const detail = await api.getTopic(topic.code, principalCode, project.code);
  assert.equal(detail.ok, true, JSON.stringify(detail.error));
  assert.deepEqual(detail.data.ideas, []);
  assert.deepEqual(detail.data.documents, []);
  const list = await api.listTopics({ projectCode: project.code, principalCode });
  assert.deepEqual([list.data[0].idea_count, list.data[0].document_count], [0, 0]);
});

test('topic detail and entry list share one version while a withdrawal commits', async () => {
  const { db, project, users } = await seededDb();
  const [topic] = await db.insert(schema.requirementTopics).values({ project_id: project.id, title: 'One snapshot',
    created_by: users.owner.id, created_at: 't0', updated_at: 't0' }).returning();
  const [entry] = await db.insert(schema.requirementTopicEntries).values({ topic_id: topic.id, author_principal_id: users.owner.id,
    entry_type: 'feedback', created_at: 't1', content: 'Initial feedback' }).returning();
  const uc = createRequirementCollaborationUseCases(db);
  const read = () => uc.getTopic(topic.code, users.owner.code, project.code);
  const detail = await fixture.overlap(
    writer => writer.query('lock table requirement_topic_entries in access exclusive mode'),
    read, async (writer, blocked) => {
      assert.ok(blocked);
      await writer.query("update requirement_topics set title = 'After withdrawal' where id = $1", [topic.id]);
      await writer.query("update requirement_topic_entries set withdrawn_at = 't2', withdrawn_by = $1 where id = $2", [users.owner.id, entry.id]);
    });
  assert.equal(detail.data.title, topic.title);
  assert.equal(detail.data.entries[0].content, 'Initial feedback');
  const next = await read();
  assert.equal(next.data.title, 'After withdrawal');
  assert.equal(next.data.entries[0].content, '');
});

test('想法可汇聚为议题，反馈重新打开议题，新决策保留替代关系', async () => {
  const ctx = await seededDb();
  const uc = createRequirementCollaborationUseCases(ctx.db);
  const idea = await uc.createIdea({
    projectCode: ctx.project.code,
    principalCode: ctx.users.author.code,
    title: 'Agent 领取任务时需要完整上下文',
    detail: '任务卡片摘要不足以支撑独立执行。',
    source: '开发复盘',
  });
  assert.equal(idea.ok, true, JSON.stringify(idea));
  const topic = await uc.createTopic({
    projectCode: ctx.project.code,
    principalCode: ctx.users.author.code,
    title: '任务执行上下文如何交付',
    problemStatement: 'Agent 领取任务后信息不完整。',
    ideaCodes: [idea.data.idea_code],
  });
  assert.equal(topic.ok, true, JSON.stringify(topic));
  const first = await uc.addTopicEntry({
    topicCode: topic.data.topic_code,
    principalCode: ctx.users.owner.code,
    entryType: 'decision',
    content: '任务携带需求与设计的固定版本引用。',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const feedback = await uc.addTopicEntry({
    topicCode: topic.data.topic_code,
    principalCode: ctx.users.owner.code,
    entryType: 'feedback',
    content: '缺陷修复任务还需要缺陷上下文。',
    sourceEntityType: 'defect',
    images: [{ fileName: 'defect.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }],
  });
  assert.equal(feedback.ok, true, JSON.stringify(feedback));
  assert.equal(feedback.data.images.length, 1);
  assert.equal(feedback.data.images[0].file_name, 'defect.png');
  const revised = await uc.addTopicEntry({
    topicCode: topic.data.topic_code,
    principalCode: ctx.users.owner.code,
    entryType: 'decision',
    content: '任务按来源固定需求、设计或缺陷上下文。',
    supersedesEntryCode: first.data.entry_code,
  });
  assert.equal(revised.ok, true, JSON.stringify(revised));
  const detail = await uc.getTopic(topic.data.topic_code, ctx.users.author.code);
  assert.equal(detail.ok, true, JSON.stringify(detail));
  assert.equal(detail.data.status, 'decided');
  assert.equal(detail.data.ideas.length, 1);
  assert.deepEqual(detail.data.entries.map((entry) => entry.entry_type), ['decision', 'feedback', 'decision']);
  assert.equal(detail.data.entries[0].supersedes_entry_code, first.data.entry_code);
  assert.equal(detail.data.entries[1].images[0].data_url, 'data:image/png;base64,iVBORw0KGgo=');
});

test('议题图片拒绝不安全类型和超额数量', async () => {
  const ctx = await seededDb();
  const uc = createRequirementCollaborationUseCases(ctx.db);
  const topic = await uc.createTopic({ projectCode: ctx.project.code, principalCode: ctx.users.author.code, title: '图片约束' });
  assert.equal(topic.ok, true, JSON.stringify(topic));
  const unsafe = await uc.addTopicEntry({
    topicCode: topic.data.topic_code,
    principalCode: ctx.users.author.code,
    entryType: 'comment',
    content: '不允许 SVG',
    images: [{ fileName: 'unsafe.svg', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }],
  });
  assert.equal(unsafe.ok, false);
  assert.equal(unsafe.error.code, 'requirement_topic_image_type_invalid');
  const tooMany = await uc.addTopicEntry({
    topicCode: topic.data.topic_code,
    principalCode: ctx.users.author.code,
    entryType: 'comment',
    content: '图片过多',
    images: Array.from({ length: 5 }, (_, index) => ({ fileName: `${index}.png`, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' })),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.error.code, 'requirement_topic_images_too_many');
});

test('非决策记录由作者或 Owner 软撤回，正文与图片脱敏且决策不可撤回', async () => {
  const ctx = await seededDb();
  const uc = createRequirementCollaborationUseCases(ctx.db);
  const topic = await uc.createTopic({ projectCode: ctx.project.code, principalCode: ctx.users.author.code, title: '撤回规则' });
  assert.equal(topic.ok, true, JSON.stringify(topic));
  const decision = await uc.addTopicEntry({ topicCode: topic.data.topic_code, principalCode: ctx.users.owner.code, entryType: 'decision', content: '先采用方案 A。' });
  assert.equal(decision.ok, true, JSON.stringify(decision));
  const feedback = await uc.addTopicEntry({
    topicCode: topic.data.topic_code,
    principalCode: ctx.users.author.code,
    entryType: 'feedback',
    content: '这条反馈误发。',
    images: [{ fileName: 'mistake.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }],
  });
  assert.equal(feedback.ok, true, JSON.stringify(feedback));
  const reopened = await uc.getTopic(topic.data.topic_code, ctx.users.owner.code);
  assert.equal(reopened.data.status, 'reopened');
  const withdrawn = await uc.withdrawTopicEntry({ entryCode: feedback.data.entry_code, principalCode: ctx.users.owner.code, reason: '误发内容' });
  assert.equal(withdrawn.ok, true, JSON.stringify(withdrawn));
  const detail = await uc.getTopic(topic.data.topic_code, ctx.users.author.code);
  assert.equal(detail.ok, true, JSON.stringify(detail));
  assert.equal(detail.data.status, 'decided');
  assert.equal(detail.data.entries[0].content, '');
  assert.deepEqual(detail.data.entries[0].images, []);
  assert.equal(detail.data.entries[0].withdrawn_by_name, 'Owner');
  assert.equal(detail.data.entries[0].withdrawal_reason, '误发内容');
  assert.equal(detail.data.entries[0].can_withdraw, false);
  const decisionWithdrawal = await uc.withdrawTopicEntry({ entryCode: decision.data.entry_code, principalCode: ctx.users.author.code });
  assert.equal(decisionWithdrawal.ok, false);
  assert.equal(decisionWithdrawal.error.code, 'requirement_topic_decision_withdraw_forbidden');
});

test('文档评审固定当前 Revision 且不限制新 Revision，项目成员可投票', async () => {
  const ctx = await seededDb();
  const documents = createRequirementDocumentUseCases(ctx.db);
  const collaboration = createRequirementCollaborationUseCases(ctx.db);
  const document = await documents.createDocument({
    projectCode: ctx.project.code,
    moduleKey: 'GENERAL',
    title: '需求发现流程',
    summary: '想法、议题、文档和需求项。',
    content: '# 需求发现流程',
    principalCode: ctx.users.author.code,
  });
  assert.equal(document.ok, true, JSON.stringify(document));
  const review = await collaboration.startDocumentReview({ documentCode: document.data.document_code, principalCode: ctx.users.author.code });
  assert.equal(review.ok, true, JSON.stringify(review));
  assert.equal(review.data.revision, 1);
  const voted = await collaboration.voteDocumentReview({ reviewCode: review.data.review_code, principalCode: ctx.users.owner.code, vote: 'changes_requested', comment: '补充反馈回路。' });
  assert.equal(voted.ok, true, JSON.stringify(voted));
  assert.equal(voted.data.votes.length, 1);
  const revised = await documents.reviseDocument({
    documentCode: document.data.document_code,
    moduleKey: 'GENERAL',
    title: '需求讨论和反馈流程',
    summary: '补充反馈回路。',
    content: '# 需求发现流程\n\n开发反馈可以重新打开议题。',
    changeSummary: '补充反馈回路',
    principalCode: ctx.users.author.code,
  });
  assert.equal(revised.ok, true, JSON.stringify(revised));
  const reviews = await collaboration.listDocumentReviews(document.data.document_code, ctx.users.owner.code);
  assert.equal(reviews.ok, true, JSON.stringify(reviews));
  assert.equal(reviews.data[0].revision, 1);
  assert.equal(reviews.data[0].document_title, '需求发现流程');
  const nextReview = await collaboration.startDocumentReview({ documentCode: document.data.document_code, principalCode: ctx.users.author.code });
  assert.equal(nextReview.ok, true, JSON.stringify(nextReview));
  assert.equal(nextReview.data.revision, 2);
  assert.equal(nextReview.data.document_title, '需求讨论和反馈流程');
});

async function reviewFixture() {
  const ctx = await seededDb();
  const { db, project, users } = ctx;
  const document = await insertRequirementDocument(db, { projectId: project.id, moduleKey: 'GENERAL',
    title: 'Rule', ownerPrincipalId: users.author.id });
  async function add(start, count) {
    const revisions = await db.insert(schema.requirementDocumentRevisions).values(Array.from({ length: count }, (_, index) => {
      const revision = start + index;
      return { document_id: document.id, revision, title: 'Rule ' + revision, summary: 'Scope',
        content: 'Private text'.repeat(4096), change_summary: 'Review request', created_by: users.author.id, created_at: 't0' };
    })).returning({ id: schema.requirementDocumentRevisions.id, revision: schema.requirementDocumentRevisions.revision });
    await db.update(schema.requirementDocuments).set({ title: 'Rule ' + (start + count - 1), current_revision: start + count - 1 })
      .where(eq(schema.requirementDocuments.id, document.id));
    const reviews = await db.insert(schema.requirementDocumentReviews).values(revisions.map(row => ({
      document_revision_id: row.id, requested_by: row.revision % 2 === 0 ? users.owner.id : users.author.id,
      opened_at: 't' + String(row.revision).padStart(3, '0'),
    }))).returning();
    await db.insert(schema.requirementDocumentReviewVotes).values(reviews.flatMap((row, index) => [
      { review_id: row.id, principal_id: users.author.id, vote: 'abstain', comment: 'A' + (start + index), responded_at: 't2' },
      { review_id: row.id, principal_id: users.owner.id, vote: 'support', comment: 'B' + (start + index), responded_at: 't1' },
    ]));
    return reviews;
  }
  const [review] = await add(1, 1);
  return { ...ctx, document, review, add };
}

test('review SQL is independent of history length and never requests document bodies', async t => {
  const { db, users, document, review, add } = await reviewFixture();
  const statements = [];
  const uc = createRequirementCollaborationUseCases(drizzle(db.$client, { schema, logger: { logQuery: (query, params) => statements.push({ query, binds: params.length }) } }));
  const measure = async invoke => {
    statements.length = 0;
    const result = await invoke();
    assert.equal(result.ok, true, JSON.stringify(result.error));
    const selects = statements.filter(({ query }) => /^select/i.test(query));
    return { data: result.data, count: selects.length, bodies: selects.filter(({ query }) => query.includes('"content"')).length,
      voteBinds: selects.find(({ query }) => query.includes('"requirement_document_review_votes"')).binds };
  };
  const list = () => measure(() => uc.listDocumentReviews(document.code, users.author.code));
  const one = await list();
  await add(2, 49);
  const many = await list();
  const detail = await measure(() => uc.getDocumentReview(review.code, users.owner.code));
  t.diagnostic(`Review SELECTs and body queries 1=${one.count}/${one.bodies} 50=${many.count}/${many.bodies} detail=${detail.count}/${detail.bodies} vote binds 1/50=${one.voteBinds}/${many.voteBinds}`);
  assert.equal(many.data.length, 50);
  assert.deepEqual(one.data[0], many.data.at(-1));
  assert.deepEqual(detail.data, one.data[0]);
  for (const [index, row] of many.data.entries()) {
    const n = 50 - index;
    assert.equal(row.revision, n);
    assert.equal(row.document_title, 'Rule ' + n);
    assert.equal(row.document_code, document.code);
    assert.equal(row.requested_by, n % 2 === 0 ? users.owner.code : users.author.code);
    assert.deepEqual(row.votes.map(vote => [vote.principal_code, vote.principal_name, vote.comment]),
      [[users.owner.code, 'Owner', 'B' + n], [users.author.code, 'Author', 'A' + n]]);
  }
  assert.equal(many.count, one.count);
  assert.equal(one.voteBinds, many.voteBinds);
  assert.ok(many.count <= 5 && detail.count <= 4);
  assert.equal(one.bodies + many.bodies + detail.bodies, 0);
});

for (const mode of ['list', 'detail']) {
  test(`review ${mode} cannot mix old access with a vote submitted after account removal`, async () => {
    const { db, users, document, review } = await reviewFixture();
    const uc = createRequirementCollaborationUseCases(db);
    const read = () => mode === 'list' ? uc.listDocumentReviews(document.code, users.author.code)
      : uc.getDocumentReview(review.code, users.author.code);
    const result = await fixture.overlap(
      writer => writer.query('lock table requirement_document_review_votes in access exclusive mode'), read,
      async (writer, blocked) => {
        assert.ok(blocked);
        await writer.query("update users set status='disabled' where id=$1", [users.author.id]);
        await writer.query("update requirement_document_review_votes set comment='Confidential' where review_id=$1", [review.id]);
      });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.deepEqual((mode === 'list' ? result.data[0] : result.data).votes.map(vote => vote.comment), ['B1', 'A1']);
    assert.equal((await read()).error.code, 'user_not_found');
  });
}

test('review vote waits for a concurrent close and cannot change the closed result', async () => {
  const { db, users, review } = await reviewFixture();
  const uc = createRequirementCollaborationUseCases(db);
  const result = await fixture.overlap(
    holder => holder.query("update requirement_document_reviews set status='closed', conclusion='passed',closed_by=$2,closed_at='t3' where id=$1", [review.id, users.owner.id]),
    () => uc.voteDocumentReview({ principalCode: users.author.code, reviewCode: review.code, vote: 'changes_requested', comment: 'Too late' }));
  assert.equal(result.error?.code, 'requirement_review_closed');
  const closed = await uc.getDocumentReview(review.code, users.author.code);
  assert.equal(closed.data.status, 'closed');
  assert.equal(closed.data.votes.find(vote => vote.principal_code === users.author.code).comment, 'A1');
});

test('review start acknowledges the winner of a concurrent request without a second audit', async () => {
  const { db, users, project } = await seededDb();
  const uc = createRequirementCollaborationUseCases(db);
  const document = await insertRequirementDocument(db, { projectId: project.id, moduleKey: 'GENERAL',
    title: 'Rule', ownerPrincipalId: users.author.id });
  const [revision] = await db.insert(schema.requirementDocumentRevisions).values({
    document_id: document.id, revision: 1, summary: 'Scope', content: '# Rule', change_summary: 'First version', created_by: users.author.id, created_at: 't0',
  }).returning();
  assert.deepEqual(await uc.listDocumentReviews(document.code, users.author.code), { ok: true, data: [] });
  const start = () => uc.startDocumentReview({ documentCode: document.code, principalCode: users.author.code });
  const result = await fixture.overlap(
    holder => holder.query("insert into requirement_document_reviews (code, document_revision_id, requested_by, opened_at) values ('00000000000000000001', $1, $2, 't1')", [revision.id, users.owner.id]),
    start);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.data.review_code, '00000000000000000001');
  assert.equal(result.data.requested_by, users.owner.code);
  assert.equal(result.data.document_title, 'Rule');
  assert.deepEqual(await start(), result);
  assert.equal((await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'requirement_document.review_started'))).length, 0);
});

test('review writer rechecks the account before voting and old untitled revisions remain unknown', async () => {
  const { db, users, document, review, add } = await reviewFixture();
  await add(2, 1);
  await db.update(schema.requirementDocumentRevisions).set({ title: null })
    .where(eq(schema.requirementDocumentRevisions.id, review.document_revision_id));
  const uc = createRequirementCollaborationUseCases(db);
  const result = await fixture.overlap(
    holder => holder.query("update users set status='disabled' where id=$1", [users.author.id]),
    () => uc.voteDocumentReview({ principalCode: users.author.code, reviewCode: review.code, vote: 'support', comment: 'Too late' }));
  assert.equal(result.error?.code, 'user_not_found');
  const detail = await uc.getDocumentReview(review.code, users.owner.code);
  assert.equal(detail.data.historical_title_unknown, true);
  assert.equal(detail.data.document_title, document.code);
  assert.deepEqual(detail.data.votes.map(vote => vote.comment), ['B1', 'A1']);
});
