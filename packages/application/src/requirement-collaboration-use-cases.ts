import { assertProjectAccess, effectiveProjectMember, isProjectManager, type AccessDb } from './project-access.js';
import { lockAggregate } from './aggregate-lock.js';
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '@team-synergy/persistence';
import { schema } from '@team-synergy/persistence';
import { DomainError, assertAuditedChange, toAuditEvent } from '@team-synergy/domain';
import { memoryRevocationHash } from './memory-tokenizer.js';
import { requirementRevisionTitle } from './document-text.js';
import { lockProjectWriteRows } from './task-write-authorization.js';
import { fail, insertAudit, now, type TaskResult } from './task-service.js';
import {
  createPublicCode,
  findProjectByCode,
  findRequirementDocumentByCode,
  findUserByCode,
} from './public-code.js';

export type RequirementIdeaStatus = 'active' | 'archived';
export type RequirementTopicStatus = 'open' | 'decided' | 'reopened' | 'archived';
export type RequirementTopicEntryType = 'comment' | 'alternative' | 'feedback' | 'decision';
export type RequirementTopicImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export interface RequirementTopicEntryImageInput { fileName: string; dataUrl: string }
export type RequirementReviewVote = 'support' | 'changes_requested' | 'abstain';
export type RequirementReviewConclusion = 'passed' | 'changes_requested' | 'no_consensus';

const readSnapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
const IDEA_STATUSES = new Set<RequirementIdeaStatus>(['active', 'archived']);
const TOPIC_STATUSES = new Set<RequirementTopicStatus>(['open', 'decided', 'reopened', 'archived']);
const ENTRY_TYPES = new Set<RequirementTopicEntryType>(['comment', 'alternative', 'feedback', 'decision']);
const REVIEW_VOTES = new Set<RequirementReviewVote>(['support', 'changes_requested', 'abstain']);
const REVIEW_CONCLUSIONS = new Set<RequirementReviewConclusion>(['passed', 'changes_requested', 'no_consensus']);
const TOPIC_IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_TOPIC_IMAGES = 4;
const MAX_TOPIC_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOPIC_IMAGES_TOTAL_BYTES = 5 * 1024 * 1024;

type MemberRow = typeof schema.members.$inferSelect;
type TopicRow = typeof schema.requirementTopics.$inferSelect;

function prepareTopicImages(images: RequirementTopicEntryImageInput[] = []) {
  if (images.length > MAX_TOPIC_IMAGES) throw new DomainError('requirement_topic_images_too_many', `每条记录最多上传 ${MAX_TOPIC_IMAGES} 张图片`);
  let totalBytes = 0;
  return images.map((image, index) => {
    const fileName = image.fileName.trim();
    if (!fileName || fileName.length > 255) throw new DomainError('requirement_topic_image_name_invalid', '图片文件名不能为空且不能超过 255 个字符');
    const match = TOPIC_IMAGE_DATA_URL.exec(image.dataUrl);
    if (!match?.[1] || !match[2]) throw new DomainError('requirement_topic_image_type_invalid', '仅支持 PNG、JPG、WebP 或 GIF 图片');
    const mimeType = match[1] as RequirementTopicImageMime;
    const payload = match[2];
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
    const byteSize = Math.floor(payload.length * 3 / 4) - padding;
    if (byteSize <= 0 || byteSize > MAX_TOPIC_IMAGE_BYTES) throw new DomainError('requirement_topic_image_too_large', '单张图片不能超过 2 MB');
    totalBytes += byteSize;
    if (totalBytes > MAX_TOPIC_IMAGES_TOTAL_BYTES) throw new DomainError('requirement_topic_images_too_large', '每条记录的图片总大小不能超过 5 MB');
    return { fileName, mimeType, byteSize, dataUrl: image.dataUrl, sortOrder: index };
  });
}

async function requireProjectMember(db: AccessDb, projectId: bigint, principalCode: string, write = false) {
  const principal = await findUserByCode(db, principalCode);
  if (!principal || principal.status !== 'active') {
    throw new DomainError('user_not_found', `用户不存在：${principalCode}`);
  }
  const member = await effectiveProjectMember(db, projectId, principal.id);
  if (!member) throw new DomainError('requirement_collaboration_forbidden', '当前用户不是项目成员');
  if (write) await assertProjectAccess(db, projectId, principal.id, 'write');
  return { principal, member };
}

async function findIdea(db: Db, code: string) {
  const [row] = await db.select().from(schema.requirementIdeas).where(eq(schema.requirementIdeas.code, code.trim())).limit(1);
  return row;
}

async function findTopic(db: Db, code: string) {
  const [row] = await db.select().from(schema.requirementTopics).where(eq(schema.requirementTopics.code, code.trim())).limit(1);
  return row;
}

async function findTopicEntry(db: Db, code: string) {
  const [row] = await db.select().from(schema.requirementTopicEntries).where(eq(schema.requirementTopicEntries.code, code.trim())).limit(1);
  return row;
}

type Author = Pick<typeof schema.users.$inferSelect, 'id' | 'code' | 'display_name'>;

async function usersByIds(db: AccessDb, ids: bigint[]) {
  if (ids.length === 0) return new Map<bigint, Author>();
  const { users } = schema;
  const rows = await db.select({ id: users.id, code: users.code, display_name: users.display_name })
    .from(users).where(inArray(users.id, [...new Set(ids)]));
  return new Map(rows.map(row => [row.id, row]));
}

function ideaDto(row: typeof schema.requirementIdeas.$inferSelect, author?: Author, topicCount = 0) {
  return {
    idea_code: row.code,
    title: row.title,
    detail: row.detail,
    source: row.source,
    status: row.status,
    created_by: author?.code ?? null,
    created_by_name: author?.display_name ?? null,
    topic_count: topicCount,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function topicFields(topic: TopicRow) {
  return {
    topic_code: topic.code, title: topic.title, problem_statement: topic.problem_statement,
    goal: topic.goal, status: topic.status, created_at: topic.created_at, updated_at: topic.updated_at,
  };
}

type TopicDecision = { entry_code: string; content: string; rationale: string | null; created_at: string };

// Count each independent relationship at its own grain. Joining all three multiplies counts,
// and fetching every historical comment just to find a decision grows with the timeline.
async function topicSummaries(db: AccessDb, projectId: bigint, extra?: SQL) {
  const { requirementTopics: topic, requirementTopicEntries: entries, projects } = schema;
  const rows = await db.select({
    topic,
    project_code: projects.code,
    idea_count: sql<number>`(select count(*)::int from ${schema.requirementTopicIdeas} l
      join ${schema.requirementIdeas} i on i.id=l.idea_id
      where l.topic_id=${topic.id} and i.project_id=${topic.project_id})`,
    document_count: sql<number>`(select count(*)::int from ${schema.requirementTopicDocuments} l
      join ${schema.requirementDocuments} d on d.id=l.document_id
      where l.topic_id=${topic.id} and d.project_id=${topic.project_id})`,
    entry_count: sql<number>`(select count(*)::int from ${entries} e where e.topic_id=${topic.id})`,
    current_decision: sql<TopicDecision | null>`(select json_build_object(
      'entry_code', e.code, 'content', e.content, 'rationale', e.rationale, 'created_at', e.created_at)
      from ${entries} e where e.topic_id=${topic.id} and e.entry_type='decision' and e.withdrawn_at is null
      order by e.created_at desc, e.id desc limit 1)`,
  }).from(topic).innerJoin(projects, eq(projects.id, topic.project_id))
    .where(and(eq(topic.project_id, projectId), extra)).orderBy(desc(topic.updated_at), desc(topic.id));
  return rows.map(({ topic: row, ...facts }) => ({ ...topicFields(row), ...facts }));
}

async function topicSummary(db: AccessDb, row: TopicRow) {
  const [summary] = await topicSummaries(db, row.project_id, eq(schema.requirementTopics.id, row.id));
  if (!summary) throw new DomainError('requirement_topic_not_found', '议题不存在');
  return summary;
}

async function readTopic(db: AccessDb, topicCode: string, principalCode: string, projectCode?: string) {
  const { requirementTopics: topics, requirementIdeas: ideas, requirementTopicIdeas: ideaLinks,
    requirementTopicEntries: entries, requirementTopicEntryImages: images, projects,
    requirementDocuments: documents, requirementTopicDocuments: documentLinks } = schema;
  const [scope] = await db.select({ topic: topics, projectCode: projects.code, projectStatus: projects.status }).from(topics)
    .innerJoin(projects, eq(projects.id, topics.project_id))
    .where(and(eq(topics.code, topicCode.trim()), projectCode === undefined ? undefined : eq(projects.code, projectCode))).limit(1);
  if (!scope) throw new DomainError('requirement_topic_not_found', `需求议题不存在：${topicCode}`);
  const { topic } = scope;
  const { principal, member } = await requireProjectMember(db, topic.project_id, principalCode);
  const writable = scope.projectStatus === 'active' && member.role !== 'viewer';
  const linkedIdeas = await db.select({
    idea: ideas,
    topicCount: sql<number>`(select count(*)::int from ${ideaLinks} l join ${topics} t on t.id=l.topic_id
      where l.idea_id=${ideas.id} and t.project_id=${topic.project_id})`,
  }).from(ideaLinks).innerJoin(ideas, eq(ideas.id, ideaLinks.idea_id))
    .where(and(eq(ideaLinks.topic_id, topic.id), eq(ideas.project_id, topic.project_id))).orderBy(asc(ideas.id));
  const linkedDocuments = await db.select({ document_code: documents.code, title: documents.title,
    current_revision: documents.current_revision, state: documents.state }).from(documentLinks)
    .innerJoin(documents, eq(documents.id, documentLinks.document_id))
    .where(and(eq(documentLinks.topic_id, topic.id), eq(documents.project_id, topic.project_id))).orderBy(asc(documents.id));
  const timeline = await db.select().from(entries).where(eq(entries.topic_id, topic.id))
    .orderBy(desc(entries.created_at), desc(entries.id));
  const authors = await usersByIds(db, [...linkedIdeas.map(({ idea }) => idea.created_by),
    ...timeline.flatMap(entry => entry.withdrawn_by ? [entry.author_principal_id, entry.withdrawn_by] : [entry.author_principal_id])]);
  const imageRows = timeline.length ? await db.select({ entryId: images.entry_id, image: { image_code: images.code,
    file_name: images.file_name, mime_type: images.mime_type, byte_size: images.byte_size, data_url: images.data_url } })
    .from(images).innerJoin(entries, eq(entries.id, images.entry_id))
    .where(and(eq(entries.topic_id, topic.id), isNull(entries.withdrawn_at))).orderBy(asc(images.sort_order), asc(images.id)) : [];
  const imagesByEntry = new Map<bigint, (typeof imageRows)[number]['image'][]>();
  for (const { entryId, image } of imageRows) {
    const group = imagesByEntry.get(entryId);
    if (group) group.push(image);
    else imagesByEntry.set(entryId, [image]);
  }
  const codes = new Map(timeline.map(entry => [entry.id, entry.code]));
  const decision = timeline.find(entry => entry.entry_type === 'decision' && !entry.withdrawn_at);
  return {
    ...topicFields(topic), project_code: scope.projectCode,
    idea_count: linkedIdeas.length, document_count: linkedDocuments.length, entry_count: timeline.length,
    current_decision: decision ? { entry_code: decision.code, content: decision.content, rationale: decision.rationale, created_at: decision.created_at } : null,
    ideas: linkedIdeas.map(({ idea, topicCount }) => ideaDto(idea, authors.get(idea.created_by), topicCount)),
    documents: linkedDocuments,
    entries: timeline.map(entry => {
      const author = authors.get(entry.author_principal_id);
      const withdrawnBy = entry.withdrawn_by ? authors.get(entry.withdrawn_by) : undefined;
      return {
        entry_code: entry.code, entry_type: entry.entry_type,
        content: entry.withdrawn_at ? '' : entry.content, rationale: entry.withdrawn_at ? null : entry.rationale,
        supersedes_entry_code: entry.supersedes_entry_id ? codes.get(entry.supersedes_entry_id) ?? null : null,
        source_entity_type: entry.withdrawn_at ? null : entry.source_entity_type,
        source_entity_code: entry.withdrawn_at ? null : entry.source_entity_code,
        author_code: author?.code ?? null, author_name: author?.display_name ?? null,
        images: imagesByEntry.get(entry.id) ?? [],
        withdrawn_at: entry.withdrawn_at, withdrawn_by_code: withdrawnBy?.code ?? null,
        withdrawn_by_name: withdrawnBy?.display_name ?? null, withdrawal_reason: entry.withdrawal_reason,
        can_withdraw: writable && !entry.withdrawn_at && entry.entry_type !== 'decision' && topic.status !== 'archived'
          && canManage(member, entry.author_principal_id, principal.id),
        created_at: entry.created_at,
      };
    }),
    can_manage: writable && canManage(member, topic.created_by, principal.id),
    can_decide: writable && topic.status !== 'archived' && isProjectManager(member.role),
  };
}

const { requirementDocumentReviews: reviews, requirementDocumentRevisions: revisions,
  requirementDocuments: documents, requirementDocumentReviewVotes: votes } = schema;
const revisionFields = { id: revisions.id, code: revisions.code, title: revisions.title, revision: revisions.revision };

// The document body is never needed for a review. Keep orphaned bindings distinguishable from an unknown code.
function reviewRows(db: AccessDb, filter: SQL) {
  return db.select({
    review: reviews,
    revision: revisionFields,
    requester: { code: schema.users.code, display_name: schema.users.display_name },
    document: { code: documents.code, title: documents.title, current_revision: documents.current_revision, project_id: documents.project_id },
  }).from(reviews)
    .leftJoin(revisions, eq(reviews.document_revision_id, revisions.id))
    .leftJoin(documents, eq(revisions.document_id, documents.id))
    .leftJoin(schema.users, eq(schema.users.id, reviews.requested_by))
    .where(filter).orderBy(desc(reviews.opened_at), desc(reviews.id));
}

type ReviewRow = Awaited<ReturnType<typeof reviewRows>>[number];

async function findReview(db: AccessDb, code: string, lock = false) {
  const query = reviewRows(db, eq(reviews.code, code.trim())).limit(1);
  const [row] = await (lock ? query.for('update', { of: reviews }) : query);
  if (!row) throw new DomainError('requirement_review_not_found', `评审不存在：${code}`);
  if (!row.document || !row.revision) throw new DomainError('requirement_document_not_found', '评审绑定的文档不存在');
  return { ...row, document: row.document, revision: row.revision };
}

async function reviewDtos(db: AccessDb, rows: ReviewRow[], voteFilter: SQL) {
  if (!rows.length) return [];
  const users = schema.users;
  const responses = await db.select({
    reviewId: votes.review_id, principal_code: users.code, principal_name: users.display_name,
    vote: votes.vote, comment: votes.comment, responded_at: votes.responded_at,
  }).from(votes).leftJoin(users, eq(users.id, votes.principal_id)).where(voteFilter)
    .orderBy(asc(votes.review_id), asc(votes.responded_at), asc(votes.principal_id));
  type Response = Omit<(typeof responses)[number], 'reviewId'>;
  const byReview = new Map<bigint, Response[]>();
  for (const { reviewId, ...response } of responses) {
    const previous = byReview.get(reviewId);
    if (previous) previous.push(response);
    else byReview.set(reviewId, [response]);
  }
  return rows.map(({ review, document, revision, requester }) => {
    if (!revision || !document) throw new DomainError('requirement_document_not_found', '评审绑定的文档不存在');
    const title = requirementRevisionTitle(document, revision);
    return {
      review_code: review.code, document_code: document.code, document_title: title ?? document.code,
      ...(title === undefined ? { historical_title_unknown: true } : {}),
      revision_code: revision.code, revision: revision.revision, status: review.status, conclusion: review.conclusion,
      requested_by: requester?.code ?? null, requested_by_name: requester?.display_name ?? null,
      opened_at: review.opened_at, closed_at: review.closed_at, votes: byReview.get(review.id) ?? [],
    };
  });
}

async function reviewDto(db: AccessDb, row: ReviewRow) {
  const [dto] = await reviewDtos(db, [row], eq(votes.review_id, row.review.id));
  return dto;
}

async function requireReviewWriter(tx: AccessDb, projectId: bigint, principalCode: string) {
  const principal = await findUserByCode(tx, principalCode);
  if (!principal) throw new DomainError('user_not_found', `用户不存在：${principalCode}`);
  await lockAggregate(tx, 'project', projectId, true);
  await lockProjectWriteRows(tx, projectId, principal.id);
  return requireProjectMember(tx, projectId, principalCode, true);
}

async function lockOpenReview(tx: AccessDb, code: string, principalCode: string) {
  const scope = await findReview(tx, code);
  const { principal } = await requireReviewWriter(tx, scope.document.project_id, principalCode);
  const row = await findReview(tx, code, true);
  if (row.document.project_id !== scope.document.project_id) throw new DomainError('requirement_review_not_found', `评审不存在：${code}`);
  if (row.review.status !== 'open') throw new DomainError('requirement_review_closed', '评审已经结束');
  return { row, principal };
}

function canManage(member: MemberRow, ownerId: bigint, principalId: bigint) {
  return member.role !== 'viewer' && (isProjectManager(member.role) || ownerId === principalId);
}

export function createRequirementCollaborationUseCases(db: Db) {
  async function listIdeas(cmd: { projectCode: string; principalCode: string; query?: string; status?: RequirementIdeaStatus }): Promise<TaskResult<unknown[]>> {
    try {
      const project = await findProjectByCode(db, cmd.projectCode);
      if (!project) throw new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`);
      await requireProjectMember(db, project.id, cmd.principalCode);
      const pattern = cmd.query?.trim() ? `%${cmd.query.trim()}%` : undefined;
      const rows = await db.select().from(schema.requirementIdeas).where(and(
        eq(schema.requirementIdeas.project_id, project.id),
        cmd.status ? eq(schema.requirementIdeas.status, cmd.status) : undefined,
        pattern ? or(ilike(schema.requirementIdeas.title, pattern), ilike(schema.requirementIdeas.detail, pattern)) : undefined,
      )).orderBy(desc(schema.requirementIdeas.updated_at));
      const [authors, links] = await Promise.all([
        usersByIds(db, rows.map((row) => row.created_by)),
        rows.length ? db.select().from(schema.requirementTopicIdeas).where(inArray(schema.requirementTopicIdeas.idea_id, rows.map((row) => row.id))) : Promise.resolve([]),
      ]);
      const counts = new Map<bigint, number>();
      for (const link of links) counts.set(link.idea_id, (counts.get(link.idea_id) ?? 0) + 1);
      return { ok: true, data: rows.map((row) => ideaDto(row, authors.get(row.created_by), counts.get(row.id) ?? 0)) };
    } catch (error) { return fail(error); }
  }

  async function createIdea(cmd: { projectCode: string; principalCode: string; title: string; detail?: string; source?: string }): Promise<TaskResult<unknown>> {
    try {
      const project = await findProjectByCode(db, cmd.projectCode);
      if (!project) throw new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`);
      const { principal } = await requireProjectMember(db, project.id, cmd.principalCode, true);
      const title = cmd.title.trim();
      if (!title) throw new DomainError('requirement_idea_title_required', '想法标题不能为空');
      const createdAt = now();
      const [row] = await db.insert(schema.requirementIdeas).values({
        code: createPublicCode(), project_id: project.id, title, detail: cmd.detail?.trim() ?? '', source: cmd.source?.trim() || null,
        status: 'active', created_by: principal.id, created_at: createdAt, updated_at: createdAt,
      }).returning();
      if (!row) throw new DomainError('internal_error', '想法创建失败');
      const audit = { entity_type: 'requirement_idea', entity_id: row.id, principal_id: principal.id, base_snapshot: 0, to: 'active', action: 'requirement_idea.created', payload: { project_code: project.code, title } };
      assertAuditedChange(audit); await insertAudit(db, toAuditEvent(audit, createPublicCode(), createdAt));
      return { ok: true, data: ideaDto(row, principal) };
    } catch (error) { return fail(error); }
  }

  async function updateIdea(cmd: { ideaCode: string; principalCode: string; title?: string; detail?: string; source?: string | null; status?: RequirementIdeaStatus }): Promise<TaskResult<unknown>> {
    try {
      const idea = await findIdea(db, cmd.ideaCode);
      if (!idea) throw new DomainError('requirement_idea_not_found', `想法不存在：${cmd.ideaCode}`);
      const { principal, member } = await requireProjectMember(db, idea.project_id, cmd.principalCode, true);
      if (!canManage(member, idea.created_by, principal.id)) throw new DomainError('requirement_idea_forbidden', '只有想法创建人或项目 Owner 可以修改');
      const title = cmd.title === undefined ? idea.title : cmd.title.trim();
      if (!title) throw new DomainError('requirement_idea_title_required', '想法标题不能为空');
      if (cmd.status && !IDEA_STATUSES.has(cmd.status)) throw new DomainError('requirement_idea_status_invalid', `非法想法状态：${cmd.status}`);
      const updatedAt = now();
      const [row] = await db.update(schema.requirementIdeas).set({
        title,
        detail: cmd.detail === undefined ? idea.detail : cmd.detail.trim(),
        source: cmd.source === undefined ? idea.source : cmd.source?.trim() || null,
        status: cmd.status ?? idea.status,
        updated_at: updatedAt,
      }).where(eq(schema.requirementIdeas.id, idea.id)).returning();
      if (!row) throw new DomainError('requirement_idea_not_found', `想法不存在：${cmd.ideaCode}`);
      return { ok: true, data: ideaDto(row, principal) };
    } catch (error) { return fail(error); }
  }

  async function listTopics(cmd: { projectCode: string; principalCode: string; query?: string; status?: RequirementTopicStatus }): Promise<TaskResult<unknown[]>> {
    try {
      const data = await db.transaction(async tx => {
        const project = await findProjectByCode(tx, cmd.projectCode);
        if (!project) throw new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`);
        await requireProjectMember(tx, project.id, cmd.principalCode);
        const pattern = cmd.query?.trim() ? `%${cmd.query.trim()}%` : undefined;
        const topics = schema.requirementTopics;
        return topicSummaries(tx, project.id, and(
          cmd.status ? eq(topics.status, cmd.status) : undefined,
          pattern ? or(ilike(topics.title, pattern), ilike(topics.problem_statement, pattern), ilike(topics.goal, pattern)) : undefined,
        ));
      }, readSnapshot);
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function createTopic(cmd: { projectCode: string; principalCode: string; title: string; problemStatement?: string; goal?: string; ideaCodes?: string[] }): Promise<TaskResult<unknown>> {
    try {
      const project = await findProjectByCode(db, cmd.projectCode);
      if (!project) throw new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`);
      const { principal } = await requireProjectMember(db, project.id, cmd.principalCode, true);
      const title = cmd.title.trim();
      if (!title) throw new DomainError('requirement_topic_title_required', '议题标题不能为空');
      const ideaCodes = [...new Set((cmd.ideaCodes ?? []).map((code) => code.trim()).filter(Boolean))];
      const ideas = ideaCodes.length ? await db.select().from(schema.requirementIdeas).where(inArray(schema.requirementIdeas.code, ideaCodes)) : [];
      if (ideas.some((idea) => idea.project_id !== project.id) || ideas.length !== ideaCodes.length) throw new DomainError('requirement_topic_idea_invalid', '包含不存在或不属于当前项目的想法');
      const createdAt = now();
      const row = await db.transaction(async (tx) => {
        await assertProjectAccess(tx, project.id, principal.id, 'write');
        const [topic] = await tx.insert(schema.requirementTopics).values({
          code: createPublicCode(), project_id: project.id, title, problem_statement: cmd.problemStatement?.trim() ?? '', goal: cmd.goal?.trim() ?? '',
          status: 'open', created_by: principal.id, created_at: createdAt, updated_at: createdAt,
        }).returning();
        if (!topic) throw new DomainError('internal_error', '需求议题创建失败');
        if (ideas.length) await tx.insert(schema.requirementTopicIdeas).values(ideas.map((idea) => ({ topic_id: topic.id, idea_id: idea.id, created_at: createdAt })));
        const audit = { entity_type: 'requirement_topic', entity_id: topic.id, principal_id: principal.id, base_snapshot: 0, to: 'open', action: 'requirement_topic.created', payload: { project_code: project.code, title, idea_codes: ideaCodes } };
        assertAuditedChange(audit); await insertAudit(tx, toAuditEvent(audit, createPublicCode(), createdAt));
        return topic;
      });
      return { ok: true, data: await topicSummary(db, row) };
    } catch (error) { return fail(error); }
  }

  async function getTopic(topicCode: string, principalCode: string, projectCode?: string): Promise<TaskResult<unknown>> {
    try {
      const data = await db.transaction(tx => readTopic(tx, topicCode, principalCode, projectCode), readSnapshot);
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function updateTopic(cmd: { topicCode: string; principalCode: string; title?: string; problemStatement?: string; goal?: string; status?: RequirementTopicStatus }): Promise<TaskResult<unknown>> {
    try {
      const topic = await findTopic(db, cmd.topicCode);
      if (!topic) throw new DomainError('requirement_topic_not_found', `需求议题不存在：${cmd.topicCode}`);
      const { principal, member } = await requireProjectMember(db, topic.project_id, cmd.principalCode, true);
      if (!canManage(member, topic.created_by, principal.id)) throw new DomainError('requirement_topic_forbidden', '只有议题创建人或项目 Owner 可以修改');
      const title = cmd.title === undefined ? topic.title : cmd.title.trim();
      if (!title) throw new DomainError('requirement_topic_title_required', '议题标题不能为空');
      if (cmd.status && !TOPIC_STATUSES.has(cmd.status)) throw new DomainError('requirement_topic_status_invalid', `非法议题状态：${cmd.status}`);
      const [row] = await db.transaction(async tx => {
        await lockAggregate(tx, 'project', topic.project_id);
        const [current] = await tx.select().from(schema.requirementTopics).where(eq(schema.requirementTopics.id, topic.id));
        if (!current) throw new DomainError('requirement_topic_not_found', '议题不存在');
        const access = await assertProjectAccess(tx, topic.project_id, principal.id, cmd.status !== undefined && cmd.status !== current.status ? 'manage' : 'write');
        if (!isProjectManager(access.role) && topic.created_by !== principal.id) throw new DomainError('requirement_topic_forbidden', '只有议题创建人或项目管理者可以修改');
        return tx.update(schema.requirementTopics).set({ title: cmd.title?.trim(), problem_statement: cmd.problemStatement?.trim(), goal: cmd.goal?.trim(), status: cmd.status, updated_at: now() }).where(eq(schema.requirementTopics.id, topic.id)).returning();
      });
      if (!row) throw new DomainError('requirement_topic_not_found', '议题不存在');
      return { ok: true, data: await topicSummary(db, row) };
    } catch (error) { return fail(error); }
  }

  async function addTopicEntry(cmd: { topicCode: string; principalCode: string; entryType: RequirementTopicEntryType; content: string; rationale?: string; supersedesEntryCode?: string; sourceEntityType?: string; sourceEntityCode?: string; images?: RequirementTopicEntryImageInput[] }): Promise<TaskResult<unknown>> {
    try {
      const topic = await findTopic(db, cmd.topicCode);
      if (!topic) throw new DomainError('requirement_topic_not_found', `需求议题不存在：${cmd.topicCode}`);
      const { principal } = await requireProjectMember(db, topic.project_id, cmd.principalCode, true);
      if (topic.status === 'archived') throw new DomainError('requirement_topic_archived', '已归档议题不能继续讨论');
      const content = cmd.content.trim();
      if (!content) throw new DomainError('requirement_topic_entry_content_required', '内容不能为空');
      if (!ENTRY_TYPES.has(cmd.entryType)) throw new DomainError('requirement_topic_entry_type_invalid', `非法议题记录类型：${cmd.entryType}`);
      const preparedImages = prepareTopicImages(cmd.images);
      const supersedes = cmd.supersedesEntryCode ? await findTopicEntry(db, cmd.supersedesEntryCode) : undefined;
      if (supersedes && (supersedes.topic_id !== topic.id || supersedes.entry_type !== 'decision')) throw new DomainError('requirement_topic_supersedes_invalid', '只能替代当前议题中的历史决策');
      const createdAt = now();
      const row = await db.transaction(async (tx) => {
        await lockAggregate(tx, 'project', topic.project_id);
        const [current] = await tx.select().from(schema.requirementTopics).where(eq(schema.requirementTopics.id, topic.id));
        if (!current || current.status === 'archived') throw new DomainError('requirement_topic_archived', '已归档议题不能继续讨论');
        await assertProjectAccess(tx, topic.project_id, principal.id, cmd.entryType === 'decision' ? 'manage' : 'write');
        const [entry] = await tx.insert(schema.requirementTopicEntries).values({
          code: createPublicCode(), topic_id: topic.id, entry_type: cmd.entryType, content, rationale: cmd.rationale?.trim() || null,
          supersedes_entry_id: supersedes?.id ?? null, source_entity_type: cmd.sourceEntityType?.trim() || null, source_entity_code: cmd.sourceEntityCode?.trim() || null,
          author_principal_id: principal.id, created_at: createdAt,
        }).returning();
        if (!entry) throw new DomainError('internal_error', '议题记录创建失败');
        const insertedImages = preparedImages.length ? await tx.insert(schema.requirementTopicEntryImages).values(preparedImages.map((image) => ({
          code: createPublicCode(), entry_id: entry.id, file_name: image.fileName, mime_type: image.mimeType, byte_size: image.byteSize,
          data_url: image.dataUrl, sort_order: image.sortOrder, created_at: createdAt,
        }))).returning() : [];
        const nextStatus: RequirementTopicStatus = cmd.entryType === 'decision' ? 'decided' : current.status === 'decided' && cmd.entryType === 'feedback' ? 'reopened' : current.status;
        await tx.update(schema.requirementTopics).set({ status: nextStatus, updated_at: createdAt }).where(eq(schema.requirementTopics.id, topic.id));
        const audit = { entity_type: 'requirement_topic_entry', entity_id: entry.id, principal_id: principal.id, base_snapshot: 0, to: cmd.entryType, action: `requirement_topic.${cmd.entryType}_added`, payload: { topic_code: topic.code, supersedes_entry_code: supersedes?.code ?? null, image_count: insertedImages.length } };
        assertAuditedChange(audit); await insertAudit(tx, toAuditEvent(audit, createPublicCode(), createdAt));
        return { entry, images: insertedImages };
      });
      return { ok: true, data: { entry_code: row.entry.code, entry_type: row.entry.entry_type, content: row.entry.content, rationale: row.entry.rationale, images: row.images.map((image) => ({ image_code: image.code, file_name: image.file_name, mime_type: image.mime_type, byte_size: image.byte_size, data_url: image.data_url })), created_at: row.entry.created_at } };
    } catch (error) { return fail(error); }
  }

  async function withdrawTopicEntry(cmd: { entryCode: string; principalCode: string; reason?: string }): Promise<TaskResult<unknown>> {
    try {
      const entry = await findTopicEntry(db, cmd.entryCode);
      if (!entry) throw new DomainError('requirement_topic_entry_not_found', `议题记录不存在：${cmd.entryCode}`);
      const topic = await db.select().from(schema.requirementTopics).where(eq(schema.requirementTopics.id, entry.topic_id)).limit(1).then((rows) => rows[0]);
      if (!topic) throw new DomainError('requirement_topic_not_found', '议题记录所属议题不存在');
      const { principal, member } = await requireProjectMember(db, topic.project_id, cmd.principalCode, true);
      if (topic.status === 'archived') throw new DomainError('requirement_topic_archived', '已归档议题不能撤回记录');
      if (entry.entry_type === 'decision') throw new DomainError('requirement_topic_decision_withdraw_forbidden', '决策不能撤回，请通过方案调整和新决策替代');
      if (entry.withdrawn_at) throw new DomainError('requirement_topic_entry_already_withdrawn', '该记录已经撤回');
      if (!canManage(member, entry.author_principal_id, principal.id)) throw new DomainError('requirement_topic_entry_withdraw_forbidden', '只有记录作者或项目 Owner 可以撤回');
      const reason = cmd.reason?.trim() || null;
      if (reason && reason.length > 500) throw new DomainError('requirement_topic_entry_withdraw_reason_too_long', '撤回原因不能超过 500 个字符');
      const withdrawnAt = now();
      await db.transaction(async (tx) => {
        await lockAggregate(tx, 'project', topic.project_id);
        const [current] = await tx.select().from(schema.requirementTopics).where(eq(schema.requirementTopics.id, topic.id));
        if (!current || current.status === 'archived') throw new DomainError('requirement_topic_archived', '已归档议题不能撤回记录');
        const [currentEntry] = await tx.select().from(schema.requirementTopicEntries).where(eq(schema.requirementTopicEntries.id, entry.id));
        if (!currentEntry || currentEntry.withdrawn_at) throw new DomainError('requirement_topic_entry_already_withdrawn', '该记录已经撤回');
        const access = await assertProjectAccess(tx, topic.project_id, principal.id, 'write');
        if (!isProjectManager(access.role) && entry.author_principal_id !== principal.id) throw new DomainError('requirement_topic_entry_withdraw_forbidden', '只有记录作者或项目管理者可以撤回');
        await tx.update(schema.requirementTopicEntries).set({ withdrawn_at: withdrawnAt, withdrawn_by: principal.id, withdrawal_reason: reason }).where(eq(schema.requirementTopicEntries.id, entry.id));
        const { memoryFragments, memoryCaptureReceipts, memoryRevocations } = schema;
        const [captured] = await tx.select({ text: memoryFragments.text }).from(memoryFragments)
          .innerJoin(memoryCaptureReceipts, eq(memoryCaptureReceipts.id, memoryFragments.receipt_id))
          .where(and(
            eq(memoryFragments.entry_id, currentEntry.id),
            eq(memoryFragments.state, 'discussed'),
            eq(memoryCaptureReceipts.topic_id, topic.id),
            eq(memoryCaptureReceipts.project_id, topic.project_id),
            eq(memoryCaptureReceipts.principal_id, currentEntry.author_principal_id),
          )).limit(1);
        if (captured) {
          await tx.insert(memoryRevocations).values({
            project_id: topic.project_id,
            principal_id: currentEntry.author_principal_id,
            scope: 'project',
            normalized_hash: memoryRevocationHash(captured.text),
          }).onConflictDoNothing();
        }
        const remainingEntries = await tx.select().from(schema.requirementTopicEntries).where(and(eq(schema.requirementTopicEntries.topic_id, topic.id), isNull(schema.requirementTopicEntries.withdrawn_at))).orderBy(asc(schema.requirementTopicEntries.created_at), asc(schema.requirementTopicEntries.id));
        const latestDecision = [...remainingEntries].reverse().find((candidate) => candidate.entry_type === 'decision');
        const hasFeedbackAfterDecision = latestDecision ? remainingEntries.some((candidate) => candidate.entry_type === 'feedback' && (candidate.created_at > latestDecision.created_at || (candidate.created_at === latestDecision.created_at && candidate.id > latestDecision.id))) : false;
        const nextStatus: RequirementTopicStatus = latestDecision ? hasFeedbackAfterDecision ? 'reopened' : 'decided' : 'open';
        await tx.update(schema.requirementTopics).set({ status: nextStatus, updated_at: withdrawnAt }).where(eq(schema.requirementTopics.id, topic.id));
        const audit = { entity_type: 'requirement_topic_entry', entity_id: entry.id, principal_id: principal.id, base_snapshot: 0, from: entry.entry_type, to: 'withdrawn', action: 'requirement_topic.entry_withdrawn', payload: { topic_code: topic.code, entry_code: entry.code, reason } };
        assertAuditedChange(audit); await insertAudit(tx, toAuditEvent(audit, createPublicCode(), withdrawnAt));
      });
      return { ok: true, data: { entry_code: entry.code, withdrawn_at: withdrawnAt, withdrawn_by_code: principal.code, withdrawn_by_name: principal.display_name, withdrawal_reason: reason } };
    } catch (error) { return fail(error); }
  }

  async function linkIdeas(cmd: { topicCode: string; principalCode: string; ideaCodes: string[] }): Promise<TaskResult<unknown>> {
    try {
      const topic = await findTopic(db, cmd.topicCode);
      if (!topic) throw new DomainError('requirement_topic_not_found', `需求议题不存在：${cmd.topicCode}`);
      await requireProjectMember(db, topic.project_id, cmd.principalCode, true);
      const codes = [...new Set(cmd.ideaCodes.map((code) => code.trim()).filter(Boolean))];
      const ideas = codes.length ? await db.select().from(schema.requirementIdeas).where(inArray(schema.requirementIdeas.code, codes)) : [];
      if (ideas.length !== codes.length || ideas.some((idea) => idea.project_id !== topic.project_id)) throw new DomainError('requirement_topic_idea_invalid', '包含不存在或不属于当前项目的想法');
      if (ideas.length) await db.insert(schema.requirementTopicIdeas).values(ideas.map((idea) => ({ topic_id: topic.id, idea_id: idea.id, created_at: now() }))).onConflictDoNothing();
      await db.update(schema.requirementTopics).set({ updated_at: now() }).where(eq(schema.requirementTopics.id, topic.id));
      return await getTopic(topic.code, cmd.principalCode);
    } catch (error) { return fail(error); }
  }

  async function linkDocuments(cmd: { topicCode: string; principalCode: string; documentCodes: string[] }): Promise<TaskResult<unknown>> {
    try {
      const topic = await findTopic(db, cmd.topicCode);
      if (!topic) throw new DomainError('requirement_topic_not_found', `需求议题不存在：${cmd.topicCode}`);
      await requireProjectMember(db, topic.project_id, cmd.principalCode, true);
      const codes = [...new Set(cmd.documentCodes.map((code) => code.trim()).filter(Boolean))];
      const documents = codes.length ? await db.select().from(schema.requirementDocuments).where(inArray(schema.requirementDocuments.code, codes)) : [];
      if (documents.length !== codes.length || documents.some((document) => document.project_id !== topic.project_id)) throw new DomainError('requirement_topic_document_invalid', '包含不存在或不属于当前项目的需求文档');
      if (documents.length) await db.insert(schema.requirementTopicDocuments).values(documents.map((document) => ({ topic_id: topic.id, document_id: document.id, created_at: now() }))).onConflictDoNothing();
      await db.update(schema.requirementTopics).set({ updated_at: now() }).where(eq(schema.requirementTopics.id, topic.id));
      return await getTopic(topic.code, cmd.principalCode);
    } catch (error) { return fail(error); }
  }

  async function listDocumentReviews(documentCode: string, principalCode: string): Promise<TaskResult<unknown[]>> {
    try {
      const data = await db.transaction(async tx => {
        const document = await findRequirementDocumentByCode(tx, documentCode);
        if (!document) throw new DomainError('requirement_document_not_found', `需求文档不存在：${documentCode}`);
        await requireProjectMember(tx, document.project_id, principalCode);
        const forDocument = eq(revisions.document_id, document.id);
        const reviewIds = tx.select({ id: reviews.id }).from(reviews)
          .innerJoin(revisions, eq(reviews.document_revision_id, revisions.id)).where(forDocument);
        return reviewDtos(tx, await reviewRows(tx, forDocument), inArray(votes.review_id, reviewIds));
      }, readSnapshot);
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function startDocumentReview(cmd: { documentCode: string; principalCode: string }): Promise<TaskResult<unknown>> {
    try {
      const data = await db.transaction(async tx => {
        const scope = await findRequirementDocumentByCode(tx, cmd.documentCode);
        if (!scope) throw new DomainError('requirement_document_not_found', `需求文档不存在：${cmd.documentCode}`);
        const { principal, member } = await requireReviewWriter(tx, scope.project_id, cmd.principalCode);
        const [document] = await tx.select().from(documents)
          .where(and(eq(documents.id, scope.id), eq(documents.project_id, scope.project_id))).for('share');
        if (!document) throw new DomainError('requirement_document_not_found', `需求文档不存在：${cmd.documentCode}`);
        if (!canManage(member, document.owner_principal_id, principal.id)) throw new DomainError('requirement_review_forbidden', '只有文档维护人或项目 Owner 可以发起评审');
        const [revision] = await tx.select(revisionFields).from(revisions)
          .where(and(eq(revisions.document_id, document.id), eq(revisions.revision, document.current_revision))).limit(1);
        if (!revision) throw new DomainError('requirement_document_revision_not_found', '文档当前版本不存在');
        const openedAt = now();
        const [created] = await tx.insert(reviews).values({ code: createPublicCode(), document_revision_id: revision.id,
          status: 'open', requested_by: principal.id, opened_at: openedAt })
          .onConflictDoNothing({ target: reviews.document_revision_id }).returning();
        if (created) {
          const audit = { entity_type: 'requirement_document_review', entity_id: created.id, principal_id: principal.id,
            base_snapshot: revision.revision, to: 'open', action: 'requirement_document.review_started',
            payload: { document_code: document.code, revision: revision.revision } };
          assertAuditedChange(audit);
          await insertAudit(tx, toAuditEvent(audit, createPublicCode(), openedAt));
        }
        const row = created ? { review: created, document, revision, requester: principal }
          : (await reviewRows(tx, eq(reviews.document_revision_id, revision.id)).limit(1))[0];
        if (!row) throw new DomainError('internal_error', '文档评审创建失败');
        return reviewDto(tx, row);
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function getDocumentReview(reviewCode: string, principalCode: string): Promise<TaskResult<unknown>> {
    try {
      const data = await db.transaction(async tx => {
        const row = await findReview(tx, reviewCode);
        await requireProjectMember(tx, row.document.project_id, principalCode);
        return reviewDto(tx, row);
      }, readSnapshot);
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function voteDocumentReview(cmd: { reviewCode: string; principalCode: string; vote: RequirementReviewVote; comment?: string }): Promise<TaskResult<unknown>> {
    try {
      const data = await db.transaction(async tx => {
        const { row, principal } = await lockOpenReview(tx, cmd.reviewCode, cmd.principalCode);
        if (!REVIEW_VOTES.has(cmd.vote)) throw new DomainError('requirement_review_vote_invalid', `非法评审意见：${cmd.vote}`);
        const response = { vote: cmd.vote, comment: cmd.comment?.trim() ?? '', responded_at: now() };
        await tx.insert(votes).values({ review_id: row.review.id, principal_id: principal.id, ...response })
          .onConflictDoUpdate({ target: [votes.review_id, votes.principal_id], set: response });
        return reviewDto(tx, row);
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function closeDocumentReview(cmd: { reviewCode: string; principalCode: string; conclusion: RequirementReviewConclusion }): Promise<TaskResult<unknown>> {
    try {
      const data = await db.transaction(async tx => {
        const { row, principal } = await lockOpenReview(tx, cmd.reviewCode, cmd.principalCode);
        if (!REVIEW_CONCLUSIONS.has(cmd.conclusion)) throw new DomainError('requirement_review_conclusion_invalid', `非法评审结论：${cmd.conclusion}`);
        await assertProjectAccess(tx, row.document.project_id, principal.id, 'manage');
        const [updated] = await tx.update(reviews).set({
          status: 'closed', conclusion: cmd.conclusion, closed_by: principal.id, closed_at: now(),
        }).where(and(eq(reviews.id, row.review.id), eq(reviews.status, 'open'))).returning();
        if (!updated) throw new DomainError('requirement_review_closed', '评审已经结束');
        return reviewDto(tx, { ...row, review: updated });
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  return { listIdeas, createIdea, updateIdea, listTopics, createTopic, getTopic, updateTopic, addTopicEntry, withdrawTopicEntry, linkIdeas, linkDocuments, listDocumentReviews, startDocumentReview, getDocumentReview, voteDocumentReview, closeDocumentReview };
}
