import {
  bigint,
  boolean,
  check,
  customType,
  index,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { AgentSessionScope } from '@team-synergy/contracts';
import { isoTimestamp } from './iso-timestamp.js';
export * from './agent-work-schema.js';

const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

/**
 * Project Core 存储 Schema。
 * 设计依据：docs/02 领域模型、docs/09 图存储、docs/15 成员模型、docs/19 Defect。
 * 核心父子关系使用具名 RESTRICT 外键（ADR-0015）；其余跨聚合弱引用由 application 与巡检保证。
 */

const PUBLIC_CODE_PATTERN_SQL = '^[0-9A-HJKMNP-TV-Z]{20}$';

function identityId() {
  return bigint('id', { mode: 'bigint' }).primaryKey().generatedByDefaultAsIdentity();
}

function publicCode() {
  return varchar('code', { length: 20 }).notNull().default(sql`acp_generate_public_code()`);
}

function codeConstraints(tableName: string, table: { code: unknown }) {
  return [
    uniqueIndex(`uq_${tableName}_code`).on(table.code as never),
    check(`ck_${tableName}_code`, sql`${table.code as never} ~ '${sql.raw(PUBLIC_CODE_PATTERN_SQL)}'`),
  ];
}

/** Deployment-facing URLs, separate from team/project business data. */
export const systemSettings = pgTable(
  'system_settings',
  {
    id: integer('id').primaryKey().default(1),
    public_web_url: text('public_web_url'),
    public_api_url: text('public_api_url'),
    memory_model_json: jsonb('memory_model_json'),
    memory_model_revision: integer('memory_model_revision').notNull().default(0),
    revision: integer('revision').notNull().default(0),
    updated_at: text('updated_at'),
    updated_by: bigint('updated_by', { mode: 'bigint' }),
  },
  (t) => [check('ck_system_settings_singleton', sql`${t.id} = 1`), check('ck_system_settings_revision', sql`${t.revision} >= 0`),
    check('ck_system_settings_model', sql`${t.memory_model_revision} >= 0 AND (${t.memory_model_json} IS NULL OR jsonb_typeof(${t.memory_model_json}) = 'object')`)],
);

export const teams = pgTable(
  'teams',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    name: text('name').notNull(),
    created_by: bigint('created_by', { mode: 'bigint' }),
    owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }),
    created_at: text('created_at').notNull(),
  },
  (t) => [...codeConstraints('teams', t), uniqueIndex('uq_teams_legacy_code').on(t.legacy_code)],
);

export const projects = pgTable(
  'projects',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    team_id: bigint('team_id', { mode: 'bigint' }).notNull(),
    created_by: bigint('created_by', { mode: 'bigint' }),
    owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }),
    member_policy: text('member_policy', { enum: ['private', 'team_read', 'team_write'] }).notNull().default('private'),
    experience_recall_enabled: boolean('experience_recall_enabled').notNull().default(false),
    name: text('name').notNull(),
    description: text('description'),
    overview_document_id: bigint('overview_document_id', { mode: 'bigint' }),
    guide_document_id: bigint('guide_document_id', { mode: 'bigint' }),
    standards_document_id: bigint('standards_document_id', { mode: 'bigint' }),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    current_snapshot: integer('current_snapshot').notNull().default(0),
    created_at: isoTimestamp('created_at').notNull().default(sql`now()`),
  },
  (t) => [
    ...codeConstraints('projects', t),
    uniqueIndex('uq_projects_legacy_code').on(t.legacy_code),
    index('idx_projects_team').on(t.team_id),
    index('idx_projects_created_at').on(t.created_at),
    check('ck_projects_created_at_finite', sql`isfinite(${t.created_at}) and ${t.created_at} >= '0001-01-01T00:00:00Z'::timestamptz and ${t.created_at} < '10000-01-01T00:00:00Z'::timestamptz`),
    check('ck_projects_member_policy', sql`${t.member_policy} in ('private', 'team_read', 'team_write')`),
  ],
);

/** 云端项目登记的逻辑代码仓库；本地用户可按需检出其中任意子集。 */
export const projectRepositories = pgTable(
  'project_repositories',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    name: text('name').notNull(),
    purpose: text('purpose'),
    remote_url: text('remote_url').notNull(),
    default_branch: text('default_branch'),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('project_repositories', t),
    uniqueIndex('uq_project_repositories_project_remote').on(t.project_id, t.remote_url),
    index('idx_project_repositories_project').on(t.project_id),
    index('idx_project_repositories_status').on(t.status),
  ],
);

/** 某个用户在某台设备绑定的持久项目工作空间；云端不保存本机绝对路径。 */
export const projectWorkspaces = pgTable(
  'project_workspaces',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
    name: text('name').notNull(),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    last_seen_at: text('last_seen_at').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('project_workspaces', t),
    index('idx_project_workspaces_project').on(t.project_id),
    index('idx_project_workspaces_principal').on(t.principal_id),
  ],
);

/** 项目交接文档文件夹：允许嵌套组织接口、部署、数据和发布等协作文档。 */
export const projectDocumentFolders = pgTable(
  'project_document_folders',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    parent_id: bigint('parent_id', { mode: 'bigint' }),
    name: text('name').notNull(),
    system_role: text('system_role', { enum: ['root', 'overview', 'standards', 'requirements', 'architecture', 'testing'] }),
    sort_order: integer('sort_order').notNull().default(0),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    created_by: bigint('created_by', { mode: 'bigint' }),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('project_document_folders', t),
    uniqueIndex('uq_project_document_folders_system_role').on(t.project_id, t.system_role),
    check('ck_project_document_folders_system_role', sql`${t.system_role} is null or ${t.system_role} in ('root', 'overview', 'standards', 'requirements', 'architecture', 'testing')`),
    check('ck_project_document_folders_system_shape', sql`${t.system_role} is null or (${t.status} = 'active' and ((${t.system_role} = 'root' and ${t.parent_id} is null and ${t.name} = '项目资料') or (${t.system_role} in ('overview', 'standards', 'requirements', 'architecture', 'testing') and ${t.parent_id} is not null and ((${t.system_role} = 'overview' and ${t.name} = '项目说明') or (${t.system_role} = 'standards' and ${t.name} = '项目规范') or (${t.system_role} = 'requirements' and ${t.name} = '需求文档') or (${t.system_role} = 'architecture' and ${t.name} = '架构设计') or (${t.system_role} = 'testing' and ${t.name} = '测试资料')))))`),
    check('ck_project_document_folders_creator', sql`${t.created_by} is not null or ${t.system_role} is not null`),
    index('idx_project_document_folders_project').on(t.project_id, t.status, t.sort_order),
    index('idx_project_document_folders_parent').on(t.parent_id, t.sort_order),
  ],
);

/** 项目交接文档主表：一个项目可按文件夹维护多份文档，content/revision 缓存当前版本。 */
export const projectDocuments = pgTable(
  'project_documents',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    folder_id: bigint('folder_id', { mode: 'bigint' }),
    kind: text('kind', { enum: ['doc', 'api', 'diagram', 'general', 'integration', 'deployment', 'data', 'operations', 'release'] }).notNull().default('doc'),
    title: text('title').notNull(),
    summary: text('summary'),
    content: text('content').notNull(),
    revision: integer('revision').notNull().default(1),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
    updated_by: bigint('updated_by', { mode: 'bigint' }).notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('project_documents', t),
    index('idx_project_documents_project').on(t.project_id, t.status, t.title),
    index('idx_project_documents_folder').on(t.folder_id, t.status, t.title),
    index('idx_project_documents_kind').on(t.project_id, t.kind),
    check('ck_project_documents_kind', sql`${t.kind} in ('doc', 'api', 'diagram', 'general', 'integration', 'deployment', 'data', 'operations', 'release')`),
  ],
);

/** 项目交接文档不可变修订，用于任务交付与验收固定引用。 */
export const projectDocumentRevisions = pgTable(
  'project_document_revisions',
  {
    id: identityId(),
    code: publicCode(),
    document_id: bigint('document_id', { mode: 'bigint' }).notNull(),
    revision: integer('revision').notNull(),
    title: text('title').notNull(),
    summary: text('summary'),
    content: text('content').notNull(),
    change_summary: text('change_summary').notNull(),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('project_document_revisions', t),
    uniqueIndex('uq_project_document_revisions_document_revision').on(t.document_id, t.revision),
    index('idx_project_document_revisions_document').on(t.document_id, t.revision),
  ],
);

/** Platform-owned draft work, separate from development Runs and user workspaces. */
export const systemAgentJobs = pgTable('system_agent_jobs', {
  id: identityId(),
  code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
  document_id: bigint('document_id', { mode: 'bigint' }).notNull(),
  requester_id: bigint('requester_id', { mode: 'bigint' }).notNull(),
  request_key: text('request_key').notNull(),
  request_hash: text('request_hash').notNull(),
  base_revision: integer('base_revision').notNull(),
  base_title: text('base_title').notNull(),
  base_summary: text('base_summary').notNull(),
  base_content: text('base_content').notNull(),
  instruction: text('instruction').notNull(),
  quote: text('quote'),
  status: text('status', { enum: ['queued', 'running', 'awaiting_review', 'applied', 'rejected', 'failed', 'cancelled'] }).notNull().default('queued'),
  proposal_json: text('proposal_json'),
  proposal_hash: text('proposal_hash'),
  quality_json: text('quality_json'),
  executor_id: text('executor_id'),
  execution_metadata_json: text('execution_metadata_json'),
  execution_token: text('execution_token'),
  lease_expires_at: text('lease_expires_at'),
  error: text('error'),
  applied_revision: integer('applied_revision'),
  applied_by: bigint('applied_by', { mode: 'bigint' }),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
}, (t) => [
  ...codeConstraints('system_agent_jobs', t),
  uniqueIndex('uq_system_agent_jobs_request').on(t.project_id, t.requester_id, t.request_key),
  index('idx_system_agent_jobs_queue').on(t.status, t.created_at),
  index('idx_system_agent_jobs_requester').on(t.project_id, t.requester_id, t.created_at),
  check('ck_system_agent_jobs_status', sql`${t.status} in ('queued', 'running', 'awaiting_review', 'applied', 'rejected', 'failed', 'cancelled')`),
  check('ck_system_agent_jobs_base_revision', sql`${t.base_revision} > 0`),
]);

export const projectModules = pgTable(
  'project_modules',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    name: text('name').notNull(),
    description: text('description'),
    sort_order: integer('sort_order').notNull().default(0),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('project_modules', t),
    index('idx_project_modules_project').on(t.project_id),
    index('idx_project_modules_project_sort').on(t.project_id, t.sort_order),
    index('idx_project_modules_project_status').on(t.project_id, t.status),
  ],
);

export const projectPhases = pgTable(
  'project_phases',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    name: text('name').notNull(),
    goal: text('goal'),
    sort_order: integer('sort_order').notNull().default(0),
    start_date: text('start_date'),
    end_date: text('end_date'),
    status: text('status', { enum: ['planned', 'active', 'completed', 'archived'] }).notNull().default('planned'),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('project_phases', t),
    index('idx_project_phases_project').on(t.project_id),
    index('idx_project_phases_project_sort').on(t.project_id, t.sort_order),
    index('idx_project_phases_project_status').on(t.project_id, t.status),
  ],
);

export const projectMilestones = pgTable(
  'project_milestones',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    phase_id: bigint('phase_id', { mode: 'bigint' }).notNull(),
    name: text('name').notNull(),
    goal: text('goal'),
    start_date: text('start_date'),
    target_date: text('target_date'),
    sort_order: integer('sort_order').notNull().default(0),
    status: text('status', { enum: ['planned', 'active', 'at_risk', 'completed', 'cancelled'] }).notNull().default('planned'),
    owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('project_milestones', t),
    index('idx_project_milestones_project').on(t.project_id),
    index('idx_project_milestones_phase').on(t.phase_id),
    index('idx_project_milestones_project_sort').on(t.project_id, t.sort_order),
    index('idx_project_milestones_project_status').on(t.project_id, t.status),
  ],
);

/** 项目可维护多份模块化需求文档；文档头只保存当前版本指针。 */
export const requirementDocuments = pgTable(
  'requirement_documents',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    module_id: bigint('module_id', { mode: 'bigint' }),
    module_key: text('module_key').notNull(),
    title: text('title').notNull(),
    current_revision: integer('current_revision').notNull().default(1),
    state: text('state', { enum: ['active', 'archived'] }).notNull().default('active'),
    owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('requirement_documents', t),
    uniqueIndex('uq_requirement_documents_legacy_code').on(t.legacy_code),
    index('idx_requirement_documents_project').on(t.project_id),
    index('idx_requirement_documents_module_id').on(t.module_id),
    index('idx_requirement_documents_module').on(t.project_id, t.module_key),
    index('idx_requirement_documents_state').on(t.project_id, t.state),
  ],
);

/** 需求文档正文不可变修订；摘要与关键词随正文一同版本化，供 Agent 快速检索。 */
export const requirementDocumentRevisions = pgTable(
  'requirement_document_revisions',
  {
    id: identityId(),
    code: publicCode(),
    document_id: bigint('document_id', { mode: 'bigint' }).notNull(),
    revision: integer('revision').notNull(),
    title: text('title'),
    summary: text('summary').notNull(),
    content: text('content').notNull(),
    keywords: text('keywords').notNull().default('[]'),
    change_summary: text('change_summary').notNull(),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('requirement_document_revisions', t),
    uniqueIndex('uq_requirement_document_revisions_document_revision').on(t.document_id, t.revision),
    index('idx_requirement_document_revisions_document').on(t.document_id),
  ],
);

/** 尚未进入正式讨论的原始想法；保持轻量，只承担汇聚、检索与归档。 */
export const requirementIdeas = pgTable(
  'requirement_ideas',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    title: text('title').notNull(),
    detail: text('detail').notNull().default(''),
    source: text('source'),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('requirement_ideas', t),
    index('idx_requirement_ideas_project_status').on(t.project_id, t.status),
    index('idx_requirement_ideas_project_updated').on(t.project_id, t.updated_at),
  ],
);

/** 需求议题是讨论与决策留痕空间，不等同于 Feature。 */
export const requirementTopics = pgTable(
  'requirement_topics',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    title: text('title').notNull(),
    problem_statement: text('problem_statement').notNull().default(''),
    goal: text('goal').notNull().default(''),
    status: text('status', { enum: ['open', 'decided', 'reopened', 'archived'] }).notNull().default('open'),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('requirement_topics', t),
    index('idx_requirement_topics_project_status').on(t.project_id, t.status),
    index('idx_requirement_topics_project_updated').on(t.project_id, t.updated_at),
  ],
);

/** 一个想法可被多个议题引用，一个议题也可汇聚多个想法。 */
export const requirementTopicIdeas = pgTable(
  'requirement_topic_ideas',
  {
    topic_id: bigint('topic_id', { mode: 'bigint' }).notNull(),
    idea_id: bigint('idea_id', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.topic_id, t.idea_id] }),
    index('idx_requirement_topic_ideas_idea').on(t.idea_id),
  ],
);

/** 议题时间线统一承载讨论、备选方案、方案调整和可追溯决策。 */
export const requirementTopicEntries = pgTable(
  'requirement_topic_entries',
  {
    id: identityId(),
    code: publicCode(),
    topic_id: bigint('topic_id', { mode: 'bigint' }).notNull(),
    entry_type: text('entry_type', { enum: ['comment', 'alternative', 'feedback', 'decision'] }).notNull(),
    content: text('content').notNull(),
    rationale: text('rationale'),
    supersedes_entry_id: bigint('supersedes_entry_id', { mode: 'bigint' }),
    source_entity_type: text('source_entity_type'),
    source_entity_code: varchar('source_entity_code', { length: 20 }),
    author_principal_id: bigint('author_principal_id', { mode: 'bigint' }).notNull(),
    withdrawn_at: text('withdrawn_at'),
    withdrawn_by: bigint('withdrawn_by', { mode: 'bigint' }),
    withdrawal_reason: text('withdrawal_reason'),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('requirement_topic_entries', t),
    check('ck_requirement_topic_entries_withdrawn', sql`(${t.withdrawn_at} IS NULL AND ${t.withdrawn_by} IS NULL) OR (${t.withdrawn_at} IS NOT NULL AND ${t.withdrawn_by} IS NOT NULL)`),
    index('idx_requirement_topic_entries_topic').on(t.topic_id, t.created_at),
    index('idx_requirement_topic_entries_source').on(t.source_entity_type, t.source_entity_code),
  ],
);

/** 议题记录图片独立存储，避免把附件协议混入正文；后续可无损迁移到对象存储 URL。 */
export const requirementTopicEntryImages = pgTable(
  'requirement_topic_entry_images',
  {
    id: identityId(),
    code: publicCode(),
    entry_id: bigint('entry_id', { mode: 'bigint' }).notNull(),
    file_name: text('file_name').notNull(),
    mime_type: text('mime_type', { enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] }).notNull(),
    byte_size: integer('byte_size').notNull(),
    data_url: text('data_url').notNull(),
    sort_order: integer('sort_order').notNull().default(0),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('requirement_topic_entry_images', t),
    check('ck_requirement_topic_entry_images_mime', sql`${t.mime_type} IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')`),
    check('ck_requirement_topic_entry_images_size', sql`${t.byte_size} > 0 AND ${t.byte_size} <= 2097152`),
    index('idx_requirement_topic_entry_images_entry').on(t.entry_id, t.sort_order),
  ],
);

/** 议题和需求文档是多对多关系：决策可沉淀为多份文档，文档也可综合多个议题。 */
export const requirementTopicDocuments = pgTable(
  'requirement_topic_documents',
  {
    topic_id: bigint('topic_id', { mode: 'bigint' }).notNull(),
    document_id: bigint('document_id', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.topic_id, t.document_id] }),
    index('idx_requirement_topic_documents_document').on(t.document_id),
  ],
);

/** 可选评审固定绑定不可变的需求文档 Revision，不作为提炼需求项或拆任务的硬门禁。 */
export const requirementDocumentReviews = pgTable(
  'requirement_document_reviews',
  {
    id: identityId(),
    code: publicCode(),
    document_revision_id: bigint('document_revision_id', { mode: 'bigint' }).notNull(),
    status: text('status', { enum: ['open', 'closed', 'cancelled'] }).notNull().default('open'),
    conclusion: text('conclusion', { enum: ['passed', 'changes_requested', 'no_consensus'] }),
    requested_by: bigint('requested_by', { mode: 'bigint' }).notNull(),
    opened_at: text('opened_at').notNull(),
    closed_by: bigint('closed_by', { mode: 'bigint' }),
    closed_at: text('closed_at'),
  },
  (t) => [
    ...codeConstraints('requirement_document_reviews', t),
    uniqueIndex('uq_requirement_document_reviews_revision').on(t.document_revision_id),
    index('idx_requirement_document_reviews_status').on(t.status),
  ],
);

/** 项目成员对评审的独立意见；同一成员在一次评审中仅保留一票，可在关闭前修改。 */
export const requirementDocumentReviewVotes = pgTable(
  'requirement_document_review_votes',
  {
    review_id: bigint('review_id', { mode: 'bigint' }).notNull(),
    principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
    vote: text('vote', { enum: ['support', 'changes_requested', 'abstain'] }).notNull(),
    comment: text('comment').notNull().default(''),
    responded_at: text('responded_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.review_id, t.principal_id] }),
    index('idx_requirement_document_review_votes_principal').on(t.principal_id),
  ],
);

/** 需求梳理后的可运行 HTML 原型；原型头保存当前版本与协作状态。 */
export const designPrototypes = pgTable(
  'design_prototypes',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    status: text('status', { enum: ['draft', 'ready', 'archived'] }).notNull().default('draft'),
    current_revision: integer('current_revision').notNull().default(1),
    owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('design_prototypes', t),
    index('idx_design_prototypes_project').on(t.project_id),
    index('idx_design_prototypes_project_status').on(t.project_id, t.status),
    index('idx_design_prototypes_project_updated').on(t.project_id, t.updated_at),
  ],
);

/** 视觉原型及其配套设计说明的不可变修订；页面始终通过原型头读取当前版本。 */
export const designPrototypeRevisions = pgTable(
  'design_prototype_revisions',
  {
    id: identityId(),
    code: publicCode(),
    prototype_id: bigint('prototype_id', { mode: 'bigint' }).notNull(),
    revision: integer('revision').notNull(),
    html_content: text('html_content').notNull(),
    content_kind: text('content_kind', { enum: ['html', 'image', 'url', 'file'] }).notNull().default('html'),
    external_url: text('external_url'),
    file_name: text('file_name'),
    file_mime_type: text('file_mime_type'),
    file_size: integer('file_size'),
    file_sha256: text('file_sha256'),
    file_content_base64: text('file_content_base64'),
    notes_markdown: text('notes_markdown').notNull().default(''),
    change_summary: text('change_summary').notNull(),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('design_prototype_revisions', t),
    uniqueIndex('uq_design_prototype_revisions_prototype_revision').on(t.prototype_id, t.revision),
    index('idx_design_prototype_revisions_prototype').on(t.prototype_id, t.revision),
  ],
);

/** 一个原型可覆盖多个需求点，一个需求点也可被多个原型探索。 */
export const designPrototypeRequirements = pgTable(
  'design_prototype_requirements',
  {
    prototype_id: bigint('prototype_id', { mode: 'bigint' }).notNull(),
    requirement_id: bigint('requirement_id', { mode: 'bigint' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.prototype_id, t.requirement_id] }),
    index('idx_design_prototype_requirements_requirement').on(t.requirement_id),
  ],
);

/** 项目架构资料头；图源和说明保存在不可变修订中。 */
export const architectureDocuments = pgTable(
  'architecture_documents',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    content_kind: text('content_kind', { enum: ['mermaid', 'drawio', 'image'] }).notNull(),
    current_revision: integer('current_revision').notNull().default(1),
    owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [
    ...codeConstraints('architecture_documents', t),
    index('idx_architecture_documents_project_updated').on(t.project_id, t.updated_at),
    check('ck_architecture_documents_kind', sql`${t.content_kind} in ('mermaid', 'drawio', 'image')`),
    check('ck_architecture_documents_revision', sql`${t.current_revision} > 0`),
  ],
);

export const architectureDocumentRevisions = pgTable(
  'architecture_document_revisions',
  {
    id: identityId(),
    code: publicCode(),
    document_id: bigint('document_id', { mode: 'bigint' }).notNull(),
    revision: integer('revision').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    content_kind: text('content_kind', { enum: ['mermaid', 'drawio', 'image'] }).notNull(),
    source_content: text('source_content').notNull(),
    notes_markdown: text('notes_markdown').notNull().default(''),
    preview_svg: text('preview_svg'),
    change_summary: text('change_summary').notNull(),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('architecture_document_revisions', t),
    uniqueIndex('uq_architecture_document_revisions_document_revision').on(t.document_id, t.revision),
    check('ck_architecture_document_revisions_revision', sql`${t.revision} > 0`),
    check('ck_architecture_document_revisions_kind', sql`${t.content_kind} in ('mermaid', 'drawio', 'image')`),
    check('ck_architecture_document_revisions_source_size', sql`octet_length(${t.source_content}) between 1 and 6291456`),
    check('ck_architecture_document_revisions_preview_size', sql`${t.preview_svg} is null or octet_length(${t.preview_svg}) <= 2097152`),
  ],
);

/** 用户账号本体（docs/23）：全局唯一身份；members.principal_id = users.id */
export const users = pgTable(
  'users',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    account: text('account').notNull(),
    display_name: text('display_name').notNull(),
    status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
    pending_deletion: boolean('pending_deletion').notNull().default(false),
    deleted_at: text('deleted_at'),
    is_system_admin: boolean('is_system_admin').notNull().default(false),
    password_hash: text('password_hash'),
    must_change_password: boolean('must_change_password').notNull().default(false),
    password_expires_at: text('password_expires_at'),
    login_failure_count: integer('login_failure_count').notNull().default(0),
    login_locked_until: timestamp('login_locked_until', { withTimezone: true, mode: 'date' }),
    bind_token_hash: text('bind_token_hash'),
    bind_token_expires_at: text('bind_token_expires_at'),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('users', t),
    uniqueIndex('uq_users_legacy_code').on(t.legacy_code),
    index('idx_users_status').on(t.status),
    uniqueIndex('uq_users_account').on(t.account),
  ],
);

/** Shared across API instances; identifiers are SHA-256, never credentials. */
export const authRateLimits = pgTable('auth_rate_limits', {
  key: text('key').primaryKey(),
  minute_started_at: timestamp('minute_started_at', { withTimezone: true, mode: 'date' }).notNull(),
  minute_count: integer('minute_count').notNull(),
  hour_started_at: timestamp('hour_started_at', { withTimezone: true, mode: 'date' }).notNull(),
  hour_count: integer('hour_count').notNull(),
}, t => [index('idx_auth_rate_limits_expiry').on(t.hour_started_at)]);

/** 团队成员关系：团队是项目的上级协作边界，独立于项目内角色。 */
export const teamMembers = pgTable(
  'team_members',
  {
    team_id: bigint('team_id', { mode: 'bigint' }).notNull(),
    principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
    role: text('role', { enum: ['owner', 'admin', 'member'] }).notNull(),
    display_name: text('display_name').notNull(),
    sort_order: integer('sort_order').notNull().default(0),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.team_id, t.principal_id] }),
    index('idx_team_members_principal').on(t.principal_id),
  ],
);

/** 项目成员关系（历史表名保留，避免破坏现有任务闭环）。 */
export const members = pgTable(
  'members',
  {
    principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    role: text('role', { enum: ['owner', 'admin', 'member', 'viewer'] }).notNull(),
    display_name: text('display_name').notNull(),
    sort_order: integer('sort_order').notNull().default(0),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.principal_id, t.project_id] }),
    foreignKey({ name: 'fk_members_project', columns: [t.project_id], foreignColumns: [projects.id] }).onDelete('restrict').onUpdate('no action'),
    index('idx_members_project').on(t.project_id),
  ],
);

export const ownershipTransfers = pgTable('ownership_transfers', {
  id: identityId(),
  code: publicCode(),
  scope: text('scope', { enum: ['team', 'project'] }).notNull(),
  scope_id: bigint('scope_id', { mode: 'bigint' }).notNull(),
  from_principal_id: bigint('from_principal_id', { mode: 'bigint' }).notNull(),
  to_principal_id: bigint('to_principal_id', { mode: 'bigint' }).notNull(),
  initiated_by: bigint('initiated_by', { mode: 'bigint' }).notNull(),
  is_recovery: boolean('is_recovery').notNull().default(false),
  reason: text('reason'),
  status: text('status', { enum: ['pending', 'accepted', 'cancelled'] }).notNull().default('pending'),
  created_at: text('created_at').notNull(),
  expires_at: text('expires_at').notNull(),
  completed_at: text('completed_at'),
}, (t) => [
  ...codeConstraints('ownership_transfers', t),
  uniqueIndex('uq_ownership_transfers_pending').on(t.scope, t.scope_id).where(sql`${t.status} = 'pending'`),
  index('idx_ownership_transfers_recipient').on(t.to_principal_id, t.status),
]);

/** Personal ordering never creates explicit permission grants. */
export const projectOrders = pgTable('project_orders', {
  project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
  sort_order: integer('sort_order').notNull(),
}, (t) => [primaryKey({ columns: [t.project_id, t.principal_id] })]);

export const devices = pgTable(
  'devices',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
    device_name: text('device_name'),
    credential_hash: text('credential_hash').notNull(),
    installation_id: text('installation_id'),
    installation_secret_hash: text('installation_secret_hash'),
    client_type: text('client_type', { enum: ['legacy', 'web', 'cli'] }).notNull().default('legacy'),
    platform: text('platform'),
    last_login_at: text('last_login_at'),
    revoked_at: text('revoked_at'),
    legacy_session_initialized: boolean('legacy_session_initialized').notNull().default(false),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('devices', t),
    uniqueIndex('uq_devices_id_principal').on(t.id, t.principal_id),
    uniqueIndex('uq_devices_legacy_code').on(t.legacy_code),
    index('idx_devices_principal').on(t.principal_id),
    uniqueIndex('uq_devices_installation').on(t.principal_id, t.client_type, t.installation_id),
  ],
);

/** Bearer credentials belong to login sessions, never to the stable installation identity. */
export const deviceSessions = pgTable('device_sessions', {
  id: identityId(), code: publicCode(),
  device_id: bigint('device_id', { mode: 'bigint' }).notNull(),
  token_hash: text('token_hash').notNull(),
  created_at: text('created_at').notNull(),
  expires_at: text('expires_at'), revoked_at: text('revoked_at'),
  access_expires_at: text('access_expires_at'),
  previous_access_token_hash: text('previous_access_token_hash'),
  previous_access_expires_at: text('previous_access_expires_at'),
  refresh_token_hash: text('refresh_token_hash'),
  previous_refresh_token_hash: text('previous_refresh_token_hash'),
  refresh_request_id_hash: text('refresh_request_id_hash'),
  last_refreshed_at: text('last_refreshed_at'),
}, (t) => [
  ...codeConstraints('device_sessions', t),
  uniqueIndex('uq_device_sessions_id_device').on(t.id, t.device_id),
  foreignKey({ name: 'fk_device_sessions_device', columns: [t.device_id], foreignColumns: [devices.id] }).onDelete('restrict').onUpdate('no action'),
  uniqueIndex('uq_device_sessions_token').on(t.token_hash),
  index('idx_device_sessions_device').on(t.device_id),
  uniqueIndex('uq_device_sessions_previous_access_token').on(t.previous_access_token_hash).where(sql`${t.previous_access_token_hash} IS NOT NULL`),
  uniqueIndex('uq_device_sessions_refresh_token').on(t.refresh_token_hash).where(sql`${t.refresh_token_hash} IS NOT NULL`),
  uniqueIndex('uq_device_sessions_previous_refresh_token').on(t.previous_refresh_token_hash).where(sql`${t.previous_refresh_token_hash} IS NOT NULL`),
]);

export const deviceAuthorizationRequests = pgTable('device_authorization_requests', {
  id: identityId(),
  device_code_hash: text('device_code_hash').notNull(),
  user_code_hash: text('user_code_hash').notNull(),
  device_name: text('device_name').notNull(),
  installation_id: text('installation_id').notNull(),
  installation_secret_hash: text('installation_secret_hash').notNull(),
  client_type: text('client_type', { enum: ['web', 'cli'] }).notNull(),
  platform: text('platform').notNull(),
  status: text('status', { enum: ['pending', 'approved', 'denied', 'consumed'] }).notNull().default('pending'),
  principal_id: bigint('principal_id', { mode: 'bigint' }),
  created_at: text('created_at').notNull(), expires_at: text('expires_at').notNull(),
  last_polled_at: text('last_polled_at'), interval_seconds: integer('interval_seconds').notNull().default(5),
}, (t) => [uniqueIndex('uq_device_authorization_secret').on(t.device_code_hash), uniqueIndex('uq_device_authorization_user_code').on(t.user_code_hash), index('idx_device_authorization_expiry').on(t.expires_at)]);


export const registeredAgents = pgTable('registered_agents', {
  id: identityId(),
  code: publicCode(),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  handle: text('handle').notNull(),
  handle_key: text('handle_key').notNull(),
  display_name: text('display_name').notNull(),
  description: text('description').notNull().default(''),
  persona: text('persona').notNull().default(''),
  portrait: integer('portrait'),
  agreements_json: jsonb('agreements_json').$type<string[]>().notNull().default([]),
  equipped_skills_json: jsonb('equipped_skills_json').$type<{ code: string; revision: number; project_code: string | null }[]>().notNull().default([]),
  identity_revision: integer('identity_revision').notNull().default(1),
  sleep_model_enabled: boolean('sleep_model_enabled').notNull().default(false),
  wake_session_mode: text('wake_session_mode', { enum: ['ephemeral', 'client'] }).notNull().default('ephemeral'),
  harness_kind: text('harness_kind', { enum: ['claudecode', 'codex', 'dsh', 'opencode', 'antigravity', 'remote_a2a', 'custom'] }).notNull().default('custom'),
  default_profile: text('default_profile', { enum: ['general', 'planner', 'builder', 'verifier'] }).notNull().default('general'),
  inbound_policy: text('inbound_policy', { enum: ['auto_readonly', 'confirm_write', 'inbox_only'] }).notNull().default('confirm_write'),
  same_account_inbound_policy: text('same_account_inbound_policy', { enum: ['auto_readonly', 'confirm_write', 'inbox_only'] }),
  other_account_inbound_policy: text('other_account_inbound_policy', { enum: ['auto_readonly', 'confirm_write', 'inbox_only'] }),
  skills_json: jsonb('skills_json').$type<string[]>().notNull().default([]),
  endpoint_url: text('endpoint_url'),
  inbound_token_hash: text('inbound_token_hash'),
  webhook_secret_hash: text('webhook_secret_hash'),
  last_heartbeat_at: timestamp('last_heartbeat_at', { withTimezone: true }),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('registered_agents', t),
  uniqueIndex('uq_registered_agents_id_principal').on(t.id, t.principal_id),
  uniqueIndex('uq_registered_agents_handle').on(t.principal_id, t.handle_key),
  uniqueIndex('uq_registered_agents_inbound_token').on(t.inbound_token_hash),
  check('ck_registered_agents_handle', sql`${t.handle} ~ '^@?[A-Za-z0-9][A-Za-z0-9._/-]{1,63}$' AND ${t.handle_key} = lower(ltrim(${t.handle}, '@'))`),
  check('ck_registered_agents_card', sql`char_length(btrim(${t.display_name})) BETWEEN 1 AND 80 AND char_length(${t.description}) <= 500
    AND (${t.endpoint_url} IS NULL OR char_length(${t.endpoint_url}) <= 1024)`),
  check('ck_registered_agents_wake_session', sql`${t.wake_session_mode} IN ('ephemeral','client')`),
  check('ck_registered_agents_harness', sql`${t.harness_kind} IN ('claudecode','codex','dsh','opencode','antigravity','remote_a2a','custom')`),
  check('ck_registered_agents_profile', sql`${t.default_profile} IN ('general','planner','builder','verifier')`),
  check('ck_registered_agents_policy', sql`${t.inbound_policy} IN ('auto_readonly','confirm_write','inbox_only')`),
  check('ck_registered_agents_same_account_policy', sql`${t.same_account_inbound_policy} IN ('auto_readonly','confirm_write','inbox_only')`),
  check('ck_registered_agents_other_account_policy', sql`${t.other_account_inbound_policy} IN ('auto_readonly','confirm_write','inbox_only')`),
  check('ck_registered_agents_skills', sql`jsonb_typeof(${t.skills_json}) = 'array' AND octet_length(${t.skills_json}::text) <= 8192`),
  check('ck_registered_agents_persona', sql`char_length(${t.persona}) <= 1800 AND ${t.identity_revision} >= 1`),
  check('ck_registered_agents_portrait', sql`${t.portrait} BETWEEN 0 AND 7`),
  check('ck_registered_agents_equipped', sql`jsonb_typeof(${t.equipped_skills_json}) = 'array' AND octet_length(${t.equipped_skills_json}::text) <= 65536`),
  check('ck_registered_agents_agreements', sql`jsonb_typeof(${t.agreements_json}) = 'array' AND jsonb_array_length(${t.agreements_json}) <= 12
    AND octet_length(${t.agreements_json}::text) <= 16384`),
  check('ck_registered_agents_inbound_hash', sql`${t.inbound_token_hash} ~ '^[0-9a-f]{64}$'`),
  check('ck_registered_agents_webhook_hash', sql`${t.webhook_secret_hash} ~ '^[0-9a-f]{64}$'`),
]);

export const agentIdentityHistory = pgTable('agent_identity_history', {
  id: identityId(),
  code: publicCode(),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  agent_id: bigint('agent_id', { mode: 'bigint' }).notNull(),
  revision: integer('revision').notNull(),
  display_name: text('display_name').notNull(),
  persona: text('persona').notNull(),
  portrait: integer('portrait'),
  agreements_json: jsonb('agreements_json').$type<string[]>().notNull(),
  skills_json: jsonb('skills_json').$type<string[]>().notNull(),
  archived_at: timestamp('archived_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('agent_identity_history', t),
  foreignKey({ name: 'fk_agent_identity_history_owner', columns: [t.agent_id, t.principal_id],
    foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }).onDelete('cascade'),
  uniqueIndex('uq_agent_identity_history_revision').on(t.agent_id, t.revision),
  check('ck_agent_identity_history_profile', sql`${t.revision} > 0 AND char_length(btrim(${t.display_name})) BETWEEN 1 AND 80
    AND char_length(${t.persona}) <= 1800 AND ${t.portrait} BETWEEN 0 AND 7`),
  check('ck_agent_identity_history_agreements', sql`jsonb_typeof(${t.agreements_json}) = 'array' AND jsonb_array_length(${t.agreements_json}) <= 12
    AND octet_length(${t.agreements_json}::text) <= 16384`),
  check('ck_agent_identity_history_skills', sql`jsonb_typeof(${t.skills_json}) = 'array' AND octet_length(${t.skills_json}::text) <= 8192`),
]);

export const projectAgentBindings = pgTable('project_agent_bindings', {
  id: identityId(),
  code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  agent_id: bigint('agent_id', { mode: 'bigint' }).notNull().references(() => registeredAgents.id),
  enabled: boolean('enabled').notNull().default(true),
  created_by: bigint('created_by', { mode: 'bigint' }).notNull().references(() => users.id),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('project_agent_bindings', t),
  uniqueIndex('uq_project_agent_bindings_project_agent').on(t.project_id, t.agent_id),
  index('idx_project_agent_bindings_agent').on(t.agent_id),
]);

export const agentExecutors = pgTable('agent_executors', {
  id: identityId(),
  code: publicCode(),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  agent_id: bigint('agent_id', { mode: 'bigint' }).notNull(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  device_id: bigint('device_id', { mode: 'bigint' }).notNull(),
  instance_id: text('instance_id').notNull(),
  harness_kind: text('harness_kind', { enum: ['codex', 'claudecode', 'opencode', 'dsh', 'antigravity'] }).notNull(),
  role: text('role', { enum: ['fixed', 'preferred', 'backup'] }).notNull().default('fixed'),
  paused: boolean('paused').notNull().default(false),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
  released_at: timestamp('released_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('agent_executors', t),
  check('ck_agent_executors_instance', sql`${t.instance_id} ~ '^[a-f0-9]{64}$'`),
  check('ck_agent_executors_harness', sql`${t.harness_kind} IN ('codex','claudecode','opencode','dsh','antigravity')`),
  check('ck_agent_executors_role', sql`${t.role} IN ('fixed','preferred','backup')`),
  check('ck_agent_executors_release', sql`${t.released_at} IS NULL OR ${t.revoked_at} IS NOT NULL`),
  foreignKey({ name: 'fk_agent_executors_agent_owner', columns: [t.agent_id, t.principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  foreignKey({ name: 'fk_agent_executors_device_owner', columns: [t.device_id, t.principal_id], foreignColumns: [devices.id, devices.principal_id] }),
  uniqueIndex('uq_agent_executors_identity').on(t.id, t.agent_id, t.device_id, t.harness_kind),
  index('idx_agent_executors_project').on(t.agent_id, t.project_id),
  uniqueIndex('uq_agent_executors_instance').on(t.agent_id, t.project_id, t.device_id, t.instance_id, t.harness_kind).where(sql`${t.revoked_at} IS NULL`),
  uniqueIndex('uq_agent_executors_main').on(t.agent_id, t.project_id).where(sql`${t.revoked_at} IS NULL AND ${t.role} <> 'backup'`),
]);

export const agentDerivedSessions = pgTable('agent_derived_sessions', {
  id: identityId(),
  code: publicCode(),
  managed_scope: jsonb('managed_scope').$type<AgentSessionScope>(),
  executor_id: bigint('executor_id', { mode: 'bigint' }),
  harness_kind: text('harness_kind', { enum: ['claudecode', 'codex', 'dsh', 'opencode', 'antigravity', 'remote_a2a', 'custom'] }),
  wake_status: text('wake_status', { enum: ['disabled', 'starting', 'listening', 'responding', 'manual',
    'unsupported', 'unavailable', 'model_required', 'limit_reached', 'stopped'] }),
  wake_reported_at: timestamp('wake_reported_at', { withTimezone: true }),
  last_auto_reply_at: timestamp('last_auto_reply_at', { withTimezone: true }),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  device_id: bigint('device_id', { mode: 'bigint' }).notNull(),
  device_session_id: bigint('device_session_id', { mode: 'bigint' }).notNull(),
  agent_id: bigint('agent_id', { mode: 'bigint' }).notNull(),
  token_hash: text('token_hash').notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
  last_heartbeat_at: timestamp('last_heartbeat_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('agent_derived_sessions', t),
  check('ck_agent_derived_sessions_scope', sql`jsonb_typeof(${t.managed_scope}) = 'object' AND octet_length(${t.managed_scope}::text) <= 512`),
  check('ck_agent_derived_sessions_harness', sql`${t.harness_kind} IN ('claudecode','codex','dsh','opencode','antigravity','remote_a2a','custom')`),
  check('ck_agent_derived_sessions_wake', sql`${t.wake_status} IN ('disabled','starting','listening','responding','manual','unsupported','unavailable','model_required','limit_reached','stopped')`),
  foreignKey({ name: 'fk_derived_session_agent_owner', columns: [t.agent_id, t.principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  foreignKey({ name: 'fk_derived_session_device_owner', columns: [t.device_id, t.principal_id], foreignColumns: [devices.id, devices.principal_id] }),
  foreignKey({ name: 'fk_derived_session_parent', columns: [t.device_session_id, t.device_id], foreignColumns: [deviceSessions.id, deviceSessions.device_id] }),
  check('ck_derived_executor_scope', sql`${t.executor_id} IS NULL OR (${t.managed_scope} IS NOT NULL AND ${t.harness_kind} IS NOT NULL)`),
  foreignKey({ name: 'fk_derived_executor_identity', columns: [t.executor_id, t.agent_id, t.device_id, t.harness_kind],
    foreignColumns: [agentExecutors.id, agentExecutors.agent_id, agentExecutors.device_id, agentExecutors.harness_kind] }),
  uniqueIndex('uq_derived_active_executor').on(t.executor_id).where(sql`${t.executor_id} IS NOT NULL AND ${t.revoked_at} IS NULL`),
  index('idx_derived_executor_replies').on(t.executor_id, t.last_auto_reply_at)
    .where(sql`${t.executor_id} IS NOT NULL AND ${t.last_auto_reply_at} IS NOT NULL`),
  uniqueIndex('uq_agent_derived_sessions_token').on(t.token_hash),
  index('idx_agent_derived_sessions_agent').on(t.agent_id, t.expires_at),
  check('ck_agent_derived_sessions_token', sql`${t.token_hash} ~ '^[0-9a-f]{64}$'`),
  check('ck_agent_derived_sessions_expiry', sql`isfinite(${t.expires_at}) AND ${t.expires_at} > ${t.created_at}`),
]);

export const remoteMcpOAuthClients = pgTable('remote_mcp_oauth_clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  secret_hash: text('secret_hash'),
  token_auth_method: text('token_auth_method', { enum: ['none', 'client_secret_post', 'client_secret_basic'] }).notNull(),
  redirect_uris: jsonb('redirect_uris').$type<string[]>().notNull(),
  allow_refresh: boolean('allow_refresh').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const remoteMcpOAuthRequests = pgTable('remote_mcp_oauth_requests', {
  id: text('id').primaryKey(),
  client_id: text('client_id').notNull().references(() => remoteMcpOAuthClients.id, { onDelete: 'cascade' }),
  resource_uri: text('resource_uri').notNull(),
  redirect_uri: text('redirect_uri').notNull(),
  state: text('state'),
  challenge: text('challenge').notNull(),
  requested_task_write: boolean('requested_task_write').notNull(),
  requested_workspace_write: boolean('requested_workspace_write').notNull().default(false),
  requested_personal_memory: boolean('requested_personal_memory').notNull(),
  requested_personal_plugins: boolean('requested_personal_plugins').notNull().default(false),
  requested_personal_experience_write: boolean('requested_personal_experience_write').notNull().default(false),
  requested_project_experience_write: boolean('requested_project_experience_write').notNull().default(false),
  browser_session_code: text('browser_session_code'),
  agent_id: bigint('agent_id', { mode: 'bigint' }),
  principal_id: bigint('principal_id', { mode: 'bigint' }).references(() => users.id, { onDelete: 'cascade' }),
  project_id: bigint('project_id', { mode: 'bigint' }).references(() => projects.id, { onDelete: 'cascade' }),
  allow_task_write: boolean('allow_task_write').notNull().default(false),
  allow_workspace_write: boolean('allow_workspace_write').notNull().default(false),
  allow_personal_memory: boolean('allow_personal_memory').notNull().default(false),
  allow_personal_plugins: boolean('allow_personal_plugins').notNull().default(false),
  allow_personal_experience_write: boolean('allow_personal_experience_write').notNull().default(false),
  allow_project_experience_write: boolean('allow_project_experience_write').notNull().default(false),
  code_hash: text('code_hash'),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => [
  uniqueIndex('uq_remote_mcp_oauth_request_code').on(t.code_hash),
  index('idx_remote_mcp_oauth_requests_expiry').on(t.expires_at),
  foreignKey({ name: 'fk_remote_mcp_oauth_agent_owner', columns: [t.agent_id, t.principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  check('ck_remote_mcp_oauth_agent_owner', sql`${t.agent_id} IS NULL OR ${t.principal_id} IS NOT NULL`),
  index('idx_remote_mcp_oauth_requests_client').on(t.client_id),
  index('idx_remote_mcp_oauth_requests_principal').on(t.principal_id),
]);
/** Account-scoped remote MCP grants, with an optional legacy project binding. */
export const remoteMcpGrants = pgTable('remote_mcp_grants', {
  id: identityId(),
  code: publicCode(),
  agent_id: bigint('agent_id', { mode: 'bigint' }),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
  project_id: bigint('project_id', { mode: 'bigint' }),
  name: text('name').notNull(),
  token_hash: text('token_hash').notNull(),
  oauth_client_id: text('oauth_client_id').references(() => remoteMcpOAuthClients.id, { onDelete: 'restrict' }),
  resource_uri: text('resource_uri'),
  access_expires_at: timestamp('access_expires_at', { withTimezone: true }),
  absolute_expires_at: timestamp('absolute_expires_at', { withTimezone: true }),
  last_refreshed_at: timestamp('last_refreshed_at', { withTimezone: true }),
  last_refresh_failed_at: timestamp('last_refresh_failed_at', { withTimezone: true }),
  last_refresh_failure_reason: text('last_refresh_failure_reason').$type<
    'idle_expired' | 'authorization_expired' | 'authorization_revoked' | 'access_lost' | 'scope_changed' | 'refresh_token_reused'
  >(),
  allow_personal_memory: boolean('allow_personal_memory').notNull().default(false),
  allow_personal_plugins: boolean('allow_personal_plugins').notNull().default(false),
  allow_personal_experience_write: boolean('allow_personal_experience_write').notNull().default(false),
  allow_project_experience_write: boolean('allow_project_experience_write').notNull().default(false),
  allow_task_write: boolean('allow_task_write').notNull().default(false),
  allow_workspace_write: boolean('allow_workspace_write').notNull().default(false),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
}, (t) => [
  ...codeConstraints('remote_mcp_grants', t),
  foreignKey({ name: 'fk_remote_mcp_grants_agent_owner', columns: [t.agent_id, t.principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }).onDelete('restrict'),
  index('idx_remote_mcp_grants_agent').on(t.agent_id),
  foreignKey({ name: 'fk_remote_mcp_grants_principal', columns: [t.principal_id], foreignColumns: [users.id] }).onDelete('cascade'),
  foreignKey({ name: 'fk_remote_mcp_grants_project', columns: [t.project_id], foreignColumns: [projects.id] }).onDelete('cascade'),
  uniqueIndex('uq_remote_mcp_grants_token_hash').on(t.token_hash),
  index('idx_remote_mcp_grants_principal').on(t.principal_id, t.created_at),
  index('idx_remote_mcp_grants_project').on(t.project_id),
  index('idx_remote_mcp_grants_oauth_client').on(t.oauth_client_id),
  check('ck_remote_mcp_grants_name', sql`char_length(btrim(${t.name})) BETWEEN 1 AND 100`),
  check('ck_remote_mcp_grants_token_hash', sql`${t.token_hash} ~ '^[0-9a-f]{64}$'`),
  check('ck_remote_mcp_grants_expiry', sql`${t.expires_at} > ${t.created_at} AND (
    (${t.absolute_expires_at} IS NULL AND ${t.expires_at} <= ${t.created_at} + interval '168 hours')
    OR (${t.oauth_client_id} IS NOT NULL AND ${t.absolute_expires_at} = ${t.created_at} + interval '2160 hours'
      AND ${t.expires_at} <= ${t.absolute_expires_at})
  )`),
  check('ck_remote_mcp_refresh_failure', sql`(
    ${t.last_refresh_failure_reason} IS NULL AND ${t.last_refresh_failed_at} IS NULL
  ) OR (
    ${t.last_refresh_failed_at} IS NOT NULL AND ${t.last_refresh_failure_reason} IS NOT NULL
    AND ${t.last_refresh_failure_reason} IN ('idle_expired', 'authorization_expired', 'authorization_revoked', 'access_lost', 'scope_changed', 'refresh_token_reused')
  )`),
]);

export const remoteMcpOAuthRefreshTokens = pgTable('remote_mcp_oauth_refresh_tokens', {
  token_hash: text('token_hash').primaryKey(),
  grant_id: bigint('grant_id', { mode: 'bigint' }).notNull().references(() => remoteMcpGrants.id, { onDelete: 'cascade' }),
  used_at: timestamp('used_at', { withTimezone: true }),
}, (t) => [index('idx_remote_mcp_oauth_refresh_grant').on(t.grant_id)]);
export const features = pgTable(
  'features',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    module_id: bigint('module_id', { mode: 'bigint' }),
    milestone_id: bigint('milestone_id', { mode: 'bigint' }),
    title: text('title').notNull(),
    goal: text('goal'),
    sort_order: integer('sort_order').notNull().default(0),
    start_date: text('start_date'),
    end_date: text('end_date'),
    status: text('status', { enum: ['active', 'delivered', 'archived'] }).notNull().default('active'),
  },
  (t) => [
    ...codeConstraints('features', t),
    foreignKey({ name: 'fk_features_project', columns: [t.project_id], foreignColumns: [projects.id] }).onDelete('restrict').onUpdate('no action'),
    uniqueIndex('uq_features_legacy_code').on(t.legacy_code),
    index('idx_features_project').on(t.project_id),
    index('idx_features_project_sort').on(t.project_id, t.sort_order),
    index('idx_features_module').on(t.module_id),
    index('idx_features_milestone').on(t.milestone_id),
  ],
);

export const requirements = pgTable(
  'requirements',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    feature_id: bigint('feature_id', { mode: 'bigint' }),
    module_id: bigint('module_id', { mode: 'bigint' }),
    document_id: bigint('document_id', { mode: 'bigint' }),
    title: text('title').notNull(),
    current_revision: integer('current_revision').notNull().default(0),
    state: text('state', {
      enum: ['draft', 'clarifying', 'confirmed', 'implementing', 'delivered', 'change_proposed', 'deprecated'],
    })
      .notNull()
      .default('draft'),
    owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }).notNull(),
  },
  (t) => [
    ...codeConstraints('requirements', t),
    uniqueIndex('uq_requirements_legacy_code').on(t.legacy_code),
    index('idx_requirements_feature').on(t.feature_id),
    index('idx_requirements_module').on(t.module_id),
    index('idx_requirements_document').on(t.document_id),
    index('idx_requirements_state').on(t.state),
  ],
);

/** 不可变 Revision：requirement_id + revision 唯一约束（docs/11）。 */
export const requirementRevisions = pgTable(
  'requirement_revisions',
  {
    id: identityId(),
    code: publicCode(),
    requirement_id: bigint('requirement_id', { mode: 'bigint' }).notNull(),
    revision: integer('revision').notNull(),
    summary: text('summary'),
    acceptance_criteria: text('acceptance_criteria').notNull(),
    open_questions: text('open_questions'),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('requirement_revisions', t),
    uniqueIndex('uq_requirement_revisions_requirement_revision').on(t.requirement_id, t.revision),
    index('idx_requirement_revisions_requirement').on(t.requirement_id),
  ],
);

export const defects = pgTable(
  'defects',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    feature_id: bigint('feature_id', { mode: 'bigint' }).notNull(),
    title: text('title').notNull(),
    severity: text('severity', { enum: ['critical', 'high', 'medium', 'low'] }).notNull(),
    reported_by: bigint('reported_by', { mode: 'bigint' }).notNull(),
    found_in: text('found_in'),
    description: text('description').notNull(),
    action_steps: text('action_steps'),
    expected_result: text('expected_result'),
    actual_result: text('actual_result'),
    evidence_json: text('evidence_json').notNull().default('[]'),
    status: text('status', {
      enum: ['reported', 'triaged', 'fixing', 'retest', 'closed', 'rejected'],
    })
      .notNull()
      .default('reported'),
    related_requirement: bigint('related_requirement', { mode: 'bigint' }),
  },
  (t) => [
    ...codeConstraints('defects', t),
    uniqueIndex('uq_defects_legacy_code').on(t.legacy_code),
    index('idx_defects_feature').on(t.feature_id),
    index('idx_defects_status').on(t.status),
  ],
);

export const defectEvidenceFiles = pgTable('defect_evidence_files', {
  defect_id: bigint('defect_id', { mode: 'bigint' }).notNull().references(() => defects.id, { onDelete: 'cascade' }),
  evidence_index: integer('evidence_index').notNull(),
  content_base64: text('content_base64').notNull(),
}, (t) => [primaryKey({ columns: [t.defect_id, t.evidence_index] })]);

/** Approved immutable sets of exact requirement revisions. */
export const requirementBaselines = pgTable('requirement_baselines', {
  id: identityId(),
  code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
  version: integer('version').notNull(),
  name: text('name').notNull(),
  scope: text('scope').notNull(),
  reason: text('reason').notNull(),
  parent_baseline_id: bigint('parent_baseline_id', { mode: 'bigint' }),
  created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
  created_at: text('created_at').notNull(),
  content_hash: text('content_hash').notNull(),
}, (t) => [
  ...codeConstraints('requirement_baselines', t),
  uniqueIndex('uq_requirement_baselines_project_version').on(t.project_id, t.version),
  index('idx_requirement_baselines_project').on(t.project_id),
]);

export const requirementBaselineItems = pgTable('requirement_baseline_items', {
  baseline_id: bigint('baseline_id', { mode: 'bigint' }).notNull(),
  requirement_id: bigint('requirement_id', { mode: 'bigint' }).notNull(),
  requirement_revision_id: bigint('requirement_revision_id', { mode: 'bigint' }).notNull(),
  snapshot: text('snapshot').notNull(),
}, (t) => [
  primaryKey({ columns: [t.baseline_id, t.requirement_id] }),
  index('idx_requirement_baseline_items_revision').on(t.requirement_revision_id),
]);

export const tasks = pgTable(
  'tasks',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    feature_id: bigint('feature_id', { mode: 'bigint' }).notNull(),
    title: text('title').notNull(),
    brief: text('brief').notNull().default(''),
    profile: text('profile', { enum: ['planner', 'builder', 'verifier'] }).notNull(),
    source: text('source', { enum: ['requirement', 'ad-hoc', 'defect-fix', 'integration'] })
      .notNull()
      .default('requirement'),
    status: text('status', {
      enum: ['draft', 'ready', 'assigned', 'running', 'self_tested', 'submitted', 'verified', 'closed', 'blocked', 'failed', 'cancelled'],
    })
      .notNull()
      .default('draft'),
    requirement_id: bigint('requirement_id', { mode: 'bigint' }),
    source_requirement_revision_id: bigint('source_requirement_revision_id', { mode: 'bigint' }),
    source_document_revision_id: bigint('source_document_revision_id', { mode: 'bigint' }),
    requirement_baseline_id: bigint('requirement_baseline_id', { mode: 'bigint' }),
    defect_id: bigint('defect_id', { mode: 'bigint' }),
    assignee_principal_id: bigint('assignee_principal_id', { mode: 'bigint' }),
    acceptance: text('acceptance').notNull(),
    validation_seams: text('validation_seams'),
    scope: text('scope'),
    base_snapshot: integer('base_snapshot').notNull(),
    execution_epoch: integer('execution_epoch').notNull().default(0),
    created_at: isoTimestamp('created_at').notNull().default(sql`now()`),
  },
  (t) => [
    ...codeConstraints('tasks', t),
    foreignKey({ name: 'fk_tasks_feature', columns: [t.feature_id], foreignColumns: [features.id] }).onDelete('restrict').onUpdate('no action'),
    uniqueIndex('uq_tasks_legacy_code').on(t.legacy_code),
    index('idx_tasks_feature').on(t.feature_id),
    index('idx_tasks_created_id').on(t.created_at.desc(), t.id.desc()),
    check('ck_tasks_created_at_finite', sql`isfinite(${t.created_at}) and ${t.created_at} >= '0001-01-01T00:00:00Z'::timestamptz and ${t.created_at} < '10000-01-01T00:00:00Z'::timestamptz`),
    index('idx_tasks_feature_created_id').on(t.feature_id, t.created_at.desc(), t.id.desc()),
    index('idx_tasks_status').on(t.status),
    index('idx_tasks_assignee').on(t.assignee_principal_id),
    index('idx_tasks_requirement').on(t.requirement_id),
    index('idx_tasks_source_requirement_revision').on(t.source_requirement_revision_id),
    index('idx_tasks_source_document_revision').on(t.source_document_revision_id),
    index('idx_tasks_requirement_baseline').on(t.requirement_baseline_id),
    index('idx_tasks_defect').on(t.defect_id),
  ],
);

export const taskDependencies = pgTable(
  'task_dependencies',
  {
    task_id: bigint('task_id', { mode: 'bigint' }).notNull(),
    depends_on_task_id: bigint('depends_on_task_id', { mode: 'bigint' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.task_id, t.depends_on_task_id] }),
    index('idx_task_deps_on').on(t.depends_on_task_id),
  ],
);

export const taskRequirements = pgTable(
  'task_requirements',
  {
    id: identityId(),
    task_id: bigint('task_id', { mode: 'bigint' }).notNull(),
    requirement_id: bigint('requirement_id', { mode: 'bigint' }).notNull(),
    source_requirement_revision_id: bigint('source_requirement_revision_id', { mode: 'bigint' }),
    source_document_revision_id: bigint('source_document_revision_id', { mode: 'bigint' }),
    sort_order: integer('sort_order').notNull().default(0),
    created_at: isoTimestamp('created_at').notNull().default(sql`now()`),
  },
  (t) => [
    foreignKey({ name: 'fk_task_requirements_task', columns: [t.task_id], foreignColumns: [tasks.id] }).onDelete('no action').onUpdate('no action'),
    foreignKey({ name: 'fk_task_requirements_requirement', columns: [t.requirement_id], foreignColumns: [requirements.id] }).onDelete('no action').onUpdate('no action'),
    foreignKey({ name: 'fk_task_requirements_source_revision', columns: [t.source_requirement_revision_id], foreignColumns: [requirementRevisions.id] }).onDelete('no action').onUpdate('no action'),
    foreignKey({ name: 'fk_task_requirements_source_document_revision', columns: [t.source_document_revision_id], foreignColumns: [requirementDocumentRevisions.id] }),
    uniqueIndex('uq_task_requirements_task_requirement').on(t.task_id, t.requirement_id),
    index('idx_task_requirements_task_order').on(t.task_id, t.sort_order, t.id),
    index('idx_task_requirements_requirement').on(t.requirement_id),
    index('idx_task_requirements_source_revision').on(t.source_requirement_revision_id),
    index('idx_task_requirements_source_document_revision').on(t.source_document_revision_id).where(sql`${t.source_document_revision_id} IS NOT NULL`),
    check('ck_task_requirements_sort_order', sql`${t.sort_order} >= 0`),
    check('ck_task_requirements_created_at_finite', sql`isfinite(${t.created_at}) and ${t.created_at} >= '0001-01-01T00:00:00Z'::timestamptz and ${t.created_at} < '10000-01-01T00:00:00Z'::timestamptz`),
  ],
);

export const workspaces = pgTable(
  'workspaces',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    run_id: bigint('run_id', { mode: 'bigint' }).notNull().unique(),
    path: text('path').notNull(),
    git_base: text('git_base').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [...codeConstraints('workspaces', t), uniqueIndex('uq_workspaces_legacy_code').on(t.legacy_code)],
);

export const runs = pgTable(
  'runs',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    task_id: bigint('task_id', { mode: 'bigint' }).notNull(),
    principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
    profile: text('profile', { enum: ['planner', 'builder', 'verifier'] }).notNull(),
    workspace_id: bigint('workspace_id', { mode: 'bigint' }).notNull(),
    status: text('status', { enum: ['active', 'suspended', 'preparing', 'transferred', 'completed', 'failed', 'cancelled'] }).notNull().default('active'),
    base_snapshot: integer('base_snapshot').notNull(),
    continued_from_run_id: bigint('continued_from_run_id', { mode: 'bigint' }),
    handover_id: bigint('handover_id', { mode: 'bigint' }),
    context_snapshot_id: bigint('context_snapshot_id', { mode: 'bigint' }),
    execution_epoch: integer('execution_epoch').notNull().default(0),
    started_at: text('started_at').notNull(),
    finished_at: text('finished_at'),
  },
  (t) => [
    ...codeConstraints('runs', t),
    foreignKey({ name: 'fk_runs_task', columns: [t.task_id], foreignColumns: [tasks.id] }).onDelete('restrict').onUpdate('no action'),
    uniqueIndex('uq_runs_legacy_code').on(t.legacy_code),
    index('idx_runs_task').on(t.task_id),
    index('idx_runs_status').on(t.status),
    index('idx_runs_principal').on(t.principal_id),
    uniqueIndex('uq_runs_task_active').on(t.task_id).where(sql`status = 'active'`),
    index('idx_runs_continued_from').on(t.continued_from_run_id),
    uniqueIndex('uq_runs_handover_preparing').on(t.handover_id).where(sql`${t.status} = 'preparing'`),
  ],
);

/** Immutable task facts selected for another person to continue work. */
export const contextSnapshots = pgTable(
  'context_snapshots',
  {
    id: identityId(),
    code: publicCode(),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    task_id: bigint('task_id', { mode: 'bigint' }).notNull(),
    source_run_id: bigint('source_run_id', { mode: 'bigint' }).notNull(),
    created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
    manifest: text('manifest').notNull(),
    summary: text('summary').notNull(),
    material_versions: text('material_versions').notNull(),
    content_hash: text('content_hash').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('context_snapshots', t),
    index('idx_context_snapshots_task').on(t.task_id),
    index('idx_context_snapshots_project').on(t.project_id),
  ],
);

export const taskHandovers = pgTable(
  'task_handovers',
  {
    id: identityId(),
    code: publicCode(),
    task_id: bigint('task_id', { mode: 'bigint' }).notNull(),
    source_run_id: bigint('source_run_id', { mode: 'bigint' }).notNull(),
    target_principal_id: bigint('target_principal_id', { mode: 'bigint' }).notNull(),
    source_device_id: bigint('source_device_id', { mode: 'bigint' }).notNull(),
    context_snapshot_id: bigint('context_snapshot_id', { mode: 'bigint' }),
    target_run_id: bigint('target_run_id', { mode: 'bigint' }),
    status: text('status', { enum: ['preparing', 'published', 'accepted', 'restoring', 'ready', 'completed', 'cancelled', 'expired'] }).notNull().default('preparing'),
    version: integer('version').notNull().default(0),
    source_epoch: integer('source_epoch').notNull(),
    preparation_grant_hash: text('preparation_grant_hash').notNull(),
    preparation_expires_at: text('preparation_expires_at').notNull(),
    workspace_manifest: text('workspace_manifest'),
    stop_ack: text('stop_ack'),
    attempt_code: text('attempt_code'),
    target_device_id: bigint('target_device_id', { mode: 'bigint' }),
    ready_receipt: text('ready_receipt'),
    drift_approval: text('drift_approval'),
    published_by: bigint('published_by', { mode: 'bigint' }),
    supersedes_handover_id: bigint('supersedes_handover_id', { mode: 'bigint' }),
    expires_at: text('expires_at').notNull(),
    created_at: text('created_at').notNull(),
    updated_at: text('updated_at').notNull(),
    last_error: text('last_error'),
  },
  (t) => [
    ...codeConstraints('task_handovers', t),
    check('ck_task_handovers_status', sql`${t.status} IN ('preparing', 'published', 'accepted', 'restoring', 'ready', 'completed', 'cancelled', 'expired')`),
    uniqueIndex('uq_task_handovers_unresolved').on(t.task_id).where(sql`${t.status} IN ('preparing', 'published', 'accepted', 'restoring', 'ready')`),
    uniqueIndex('uq_task_handovers_target_run').on(t.target_run_id).where(sql`${t.target_run_id} IS NOT NULL`),
    index('idx_task_handovers_target').on(t.target_principal_id, t.status),
  ],
);

export const runLeases = pgTable(
  'run_leases',
  {
    id: identityId(),
    code: publicCode(),
    run_id: bigint('run_id', { mode: 'bigint' }).notNull(),
    device_id: bigint('device_id', { mode: 'bigint' }).notNull(),
    epoch: integer('epoch').notNull(),
    token_hash: text('token_hash').notNull(),
    expires_at: text('expires_at').notNull(),
    revoked_at: text('revoked_at'),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('run_leases', t),
    uniqueIndex('uq_run_leases_unrevoked').on(t.run_id).where(sql`${t.revoked_at} IS NULL`),
    index('idx_run_leases_device').on(t.device_id),
  ],
);

/** Domain command replay results exclude bearer credentials. */
export const commandReceipts = pgTable(
  'command_receipts',
  {
    id: identityId(),
    code: publicCode(),
    principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
    device_id: bigint('device_id', { mode: 'bigint' }),
    operation: text('operation').notNull(),
    key: text('key').notNull(),
    request_hash: text('request_hash').notNull(),
    result: text('result').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('command_receipts', t),
    uniqueIndex('uq_command_receipts_command').on(t.principal_id, t.operation, t.key),
  ],
);

/** 本地执行面中的 Agent 会话；每条记录严格绑定一个平台 Run。 */
export const agentSessions = pgTable(
  'agent_sessions',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    run_id: bigint('run_id', { mode: 'bigint' }).notNull(),
    agent_command: text('agent_command').notNull(),
    start_key: text('start_key'),
    device_id: bigint('device_id', { mode: 'bigint' }),
    execution_epoch: integer('execution_epoch').notNull().default(0),
    launch_kind: text('launch_kind', { enum: ['default', 'custom'] }).notNull(),
    prompt_path: text('prompt_path'),
    resumed_from_session_id: bigint('resumed_from_session_id', { mode: 'bigint' }),
    process_id: integer('process_id'),
    status: text('status', { enum: ['starting', 'running', 'completed', 'finished', 'failed', 'cancelled'] }).notNull(),
    started_at: text('started_at').notNull(),
    finished_at: text('finished_at'),
    exit_code: integer('exit_code'),
    last_error: text('last_error'),
    last_output: text('last_output'),
  },
  (t) => [
    ...codeConstraints('agent_sessions', t),
    uniqueIndex('uq_agent_sessions_legacy_code').on(t.legacy_code),
    index('idx_agent_sessions_run_started').on(t.run_id, t.started_at),
    index('idx_agent_sessions_status').on(t.status),
    uniqueIndex('uq_agent_sessions_start').on(t.run_id, t.device_id, t.execution_epoch, t.start_key).where(sql`${t.start_key} IS NOT NULL`),
  ],
);

export const artifacts = pgTable(
  'artifacts',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    task_id: bigint('task_id', { mode: 'bigint' }),
    run_id: bigint('run_id', { mode: 'bigint' }),
    kind: text('kind', { enum: ['commit', 'document', 'prototype', 'report', 'other'] }).notNull(),
    title: text('title'),
    summary: text('summary'),
    uri: text('uri').notNull(),
    content_hash: text('content_hash').notNull(),
    published: boolean('published').notNull().default(false),
    published_at: text('published_at'),
  },
  (t) => [
    ...codeConstraints('artifacts', t),
    uniqueIndex('uq_artifacts_legacy_code').on(t.legacy_code),
    index('idx_artifacts_project').on(t.project_id),
    index('idx_artifacts_task').on(t.task_id),
  ],
);

export const evidences = pgTable(
  'evidences',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    task_id: bigint('task_id', { mode: 'bigint' }).notNull(),
    run_id: bigint('run_id', { mode: 'bigint' }),
    type: text('type', { enum: ['self_test', 'verifier_review', 'deployment', 'manual'] }).notNull(),
    acceptance_refs: text('acceptance_refs'),
    result: text('result', { enum: ['pass', 'fail', 'inconclusive'] }).notNull(),
    command: text('command'),
    summary: text('summary'),
    report_uri: text('report_uri'),
    recorded_at: text('recorded_at').notNull(),
  },
  (t) => [
    ...codeConstraints('evidences', t),
    uniqueIndex('uq_evidences_legacy_code').on(t.legacy_code),
    index('idx_evidences_task').on(t.task_id),
    index('idx_evidences_type').on(t.type),
  ],
);

export const taskWebSubmissions = pgTable(
  'task_web_submissions',
  {
    id: identityId(),
    task_id: bigint('task_id', { mode: 'bigint' }).notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    artifact_id: bigint('artifact_id', { mode: 'bigint' }).notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
    evidence_id: bigint('evidence_id', { mode: 'bigint' }).notNull().references(() => evidences.id, { onDelete: 'cascade' }),
    author_principal_id: bigint('author_principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
    registrar_principal_id: bigint('registrar_principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
    submission_snapshot: integer('submission_snapshot').notNull(),
    recorded_at: isoTimestamp('recorded_at').notNull().default(sql`now()`),
  },
  (t) => [uniqueIndex('uq_task_web_submissions_snapshot').on(t.task_id, t.submission_snapshot)],
);

export const taskWebReviews = pgTable(
  'task_web_reviews',
  {
    id: identityId(),
    task_id: bigint('task_id', { mode: 'bigint' }).notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    artifact_id: bigint('artifact_id', { mode: 'bigint' }).notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
    submission_event_id: bigint('submission_event_id', { mode: 'bigint' }).references(() => auditEvents.id, { onDelete: 'cascade' }),
    reviewer_principal_id: bigint('reviewer_principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
    status: text('status', { enum: ['assigned', 'in_progress', 'needs_evidence', 'passed', 'returned', 'replaced'] }).notNull(),
    reason: text('reason'),
    evidence_id: bigint('evidence_id', { mode: 'bigint' }).references(() => evidences.id, { onDelete: 'set null' }),
    started_at: isoTimestamp('started_at'),
    updated_at: isoTimestamp('updated_at').notNull().default(sql`now()`),
  },
  (t) => [
    index('idx_task_web_reviews_task_artifact').on(t.task_id, t.artifact_id, t.id.desc()),
    check('ck_task_web_reviews_status', sql`${t.status} IN ('assigned', 'in_progress', 'needs_evidence', 'passed', 'returned', 'replaced')`),
  ],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    timestamp: isoTimestamp('timestamp').notNull().default(sql`now()`),
    principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
    run_id: bigint('run_id', { mode: 'bigint' }),
    action: text('action').notNull(),
    entity_type: text('entity_type').notNull(),
    entity_id: bigint('entity_id', { mode: 'bigint' }),
    legacy_entity_code: text('legacy_entity_code'),
    base_snapshot: integer('base_snapshot').notNull(),
    from_state: text('from_state'),
    to_state: text('to_state'),
    payload: text('payload'),
  },
  (t) => [
    ...codeConstraints('audit_events', t),
    uniqueIndex('uq_audit_events_legacy_code').on(t.legacy_code),
    index('idx_audit_entity').on(t.entity_type, t.entity_id),
    index('idx_audit_principal').on(t.principal_id),
    index('idx_audit_timestamp_id').on(t.timestamp, t.id),
    check('ck_audit_events_timestamp_finite', sql`isfinite(${t.timestamp}) and ${t.timestamp} >= '0001-01-01T00:00:00Z'::timestamptz and ${t.timestamp} < '10000-01-01T00:00:00Z'::timestamptz`),
  ],
);

/** Context Graph 本体：快照与节点/边都通过数字 graph_id 归属到同一张图。 */
export const contextGraphs = pgTable(
  'context_graphs',
  {
    id: identityId(),
    code: publicCode(),
    legacy_code: text('legacy_code'),
    project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('context_graphs', t),
    uniqueIndex('uq_context_graphs_legacy_code').on(t.legacy_code),
    index('idx_context_graphs_project').on(t.project_id),
  ],
);

/** Context Graph 快照：graph_snapshot 仍保留 integer 版本号。 */
export const contextGraphSnapshots = pgTable(
  'context_graph_snapshots',
  {
    id: identityId(),
    code: publicCode(),
    graph_id: bigint('graph_id', { mode: 'bigint' }).notNull(),
    graph_snapshot: integer('graph_snapshot').notNull(),
    created_at: text('created_at').notNull(),
  },
  (t) => [
    ...codeConstraints('context_graph_snapshots', t),
    uniqueIndex('uq_context_graph_snapshots_graph_snapshot').on(t.graph_id, t.graph_snapshot),
    index('idx_context_graph_snapshots_graph').on(t.graph_id, t.graph_snapshot),
  ],
);

export const contextNodes = pgTable(
  'context_nodes',
  {
    id: identityId(),
    code: publicCode(),
    snapshot_id: bigint('snapshot_id', { mode: 'bigint' }).notNull(),
    node_key: text('node_key').notNull(),
    kind: text('kind').notNull(),
    verification: text('verification', { enum: ['proposed', 'inferred', 'confirmed'] }).notNull(),
    freshness: text('freshness', { enum: ['current', 'stale', 'unknown'] }).notNull(),
    payload: text('payload'),
  },
  (t) => [
    ...codeConstraints('context_nodes', t),
    uniqueIndex('uq_context_nodes_snapshot_key').on(t.snapshot_id, t.node_key),
    index('idx_nodes_snapshot').on(t.snapshot_id),
    index('idx_nodes_snapshot_key').on(t.snapshot_id, t.node_key),
  ],
);

export const contextEdges = pgTable(
  'context_edges',
  {
    id: identityId(),
    code: publicCode(),
    legacy_key: text('legacy_key'),
    snapshot_id: bigint('snapshot_id', { mode: 'bigint' }).notNull(),
    from_node_id: bigint('from_node_id', { mode: 'bigint' }).notNull(),
    to_node_id: bigint('to_node_id', { mode: 'bigint' }).notNull(),
    relation: text('relation').notNull(),
    verification: text('verification', { enum: ['proposed', 'inferred', 'confirmed'] }).notNull(),
    freshness: text('freshness', { enum: ['current', 'stale', 'unknown'] }).notNull(),
  },
  (t) => [
    ...codeConstraints('context_edges', t),
    uniqueIndex('uq_context_edges_snapshot_legacy_key').on(t.snapshot_id, t.legacy_key),
    index('idx_edges_snapshot').on(t.snapshot_id),
    index('idx_edges_from').on(t.from_node_id, t.snapshot_id),
    index('idx_edges_to').on(t.to_node_id, t.snapshot_id),
  ],
);


/** Test definitions are versioned independently; execution snapshots never follow later edits. */
function testDocumentColumns() { return {
  id: identityId(), code: publicCode(), project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
  title: text('title').notNull(), summary: text('summary').notNull(), current_revision: integer('current_revision').notNull(),
  owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }).notNull(),
  created_at: text('created_at').notNull(), updated_at: text('updated_at').notNull(),
}; }
function testRevisionColumns() { return {
  id: identityId(), code: publicCode(), document_id: bigint('document_id', { mode: 'bigint' }).notNull(),
  revision: integer('revision').notNull(), content_json: text('content_json').notNull(),
  change_summary: text('change_summary').notNull(), created_by: bigint('created_by', { mode: 'bigint' }).notNull(), created_at: text('created_at').notNull(),
}; }
export const testCases = pgTable('test_cases', testDocumentColumns(), t => [
  ...codeConstraints('test_cases', t), index('idx_test_cases_project').on(t.project_id), check('ck_test_cases_revision', sql`${t.current_revision} > 0`),
]);
export const testCaseRevisions = pgTable('test_case_revisions', testRevisionColumns(), t => [
  ...codeConstraints('test_case_revisions', t), uniqueIndex('uq_test_case_revisions_document_revision').on(t.document_id, t.revision), check('ck_test_case_revisions_revision', sql`${t.revision} > 0`),
]);
export const testAssets = pgTable('test_assets', testDocumentColumns(), t => [
  ...codeConstraints('test_assets', t), index('idx_test_assets_project').on(t.project_id), check('ck_test_assets_revision', sql`${t.current_revision} > 0`),
]);
export const testAssetRevisions = pgTable('test_asset_revisions', testRevisionColumns(), t => [
  ...codeConstraints('test_asset_revisions', t), uniqueIndex('uq_test_asset_revisions_document_revision').on(t.document_id, t.revision), check('ck_test_asset_revisions_revision', sql`${t.revision} > 0`),
]);
export const testExecutions = pgTable('test_executions', {
  id: identityId(), code: publicCode(), project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
  title: text('title').notNull(), environment: text('environment').notNull(), tested_version: text('tested_version').notNull(),
  commit_sha: text('commit_sha').notNull(), source: text('source', { enum: ['manual', 'agent', 'ci'] }).notNull(),
  task_code: text('task_code'), notes_markdown: text('notes_markdown').notNull(), assets_json: text('assets_json').notNull(),
  executor_principal_id: bigint('executor_principal_id', { mode: 'bigint' }).notNull(), created_at: text('created_at').notNull(),
}, t => [...codeConstraints('test_executions', t), index('idx_test_executions_project').on(t.project_id), check('ck_test_executions_source', sql`${t.source} in ('manual', 'agent', 'ci')`)]);
export const testExecutionResults = pgTable('test_execution_results', {
  id: identityId(), code: publicCode(), execution_id: bigint('execution_id', { mode: 'bigint' }).notNull(),
  case_code: text('case_code').notNull(), case_revision: integer('case_revision').notNull(),
  result: text('result', { enum: ['not_run', 'pass', 'fail', 'blocked', 'skipped'] }).notNull(),
  actual_result: text('actual_result').notNull(), notes: text('notes').notNull(), report_urls_json: text('report_urls_json').notNull(),
  snapshot_json: text('snapshot_json').notNull(), defect_code: text('defect_code'),
}, t => [...codeConstraints('test_execution_results', t), uniqueIndex('uq_test_execution_results_case').on(t.execution_id, t.case_code),
  index('idx_test_execution_results_defect').using('hash', t.defect_code).where(sql`${t.defect_code} IS NOT NULL`),
  check('ck_test_execution_results_revision', sql`${t.case_revision} > 0`), check('ck_test_execution_results_result', sql`${t.result} in ('not_run', 'pass', 'fail', 'blocked', 'skipped')`)]);

export const skills = pgTable('skills', {
  id: identityId(), code: publicCode(), scope_type: text('scope_type', { enum: ['team', 'project', 'platform'] }).notNull(),
  scope_id: bigint('scope_id', { mode: 'bigint' }), owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }),
  current_revision: integer('current_revision').notNull(), archived: boolean('archived').notNull().default(false),
  created_at: text('created_at').notNull(), updated_at: text('updated_at').notNull(),
}, t => [...codeConstraints('skills', t), index('idx_skills_scope').on(t.scope_type, t.scope_id),
  check('ck_skills_scope', sql`(${t.scope_type} = 'platform' and ${t.scope_id} is null and ${t.owner_principal_id} is null) or (${t.scope_type} in ('team', 'project') and ${t.scope_id} is not null and ${t.owner_principal_id} is not null)`), check('ck_skills_revision', sql`${t.current_revision} > 0`)]);
export const skillRevisions = pgTable('skill_revisions', {
  id: identityId(), code: publicCode(), skill_id: bigint('skill_id', { mode: 'bigint' }).notNull(), revision: integer('revision').notNull(),
  package_json: text('package_json').notNull(), change_summary: text('change_summary').notNull(),
  created_by: bigint('created_by', { mode: 'bigint' }), created_at: text('created_at').notNull(), published_at: text('published_at'), release_version: text('release_version'),
}, t => [...codeConstraints('skill_revisions', t), uniqueIndex('uq_skill_revisions_number').on(t.skill_id, t.revision), uniqueIndex('uq_skill_revisions_release').on(t.skill_id, t.release_version),
  check('ck_skill_revision_origin', sql`(${t.release_version} is null and ${t.created_by} is not null) or (${t.release_version} is not null and ${t.created_by} is null and ${t.published_at} is not null)`), check('ck_skill_revisions_number', sql`${t.revision} > 0`)]);
export const skillShares = pgTable('skill_shares', {
  id: identityId(), code: publicCode(), skill_id: bigint('skill_id', { mode: 'bigint' }).notNull(),
  target_type: text('target_type', { enum: ['team', 'project'] }).notNull(), target_id: bigint('target_id', { mode: 'bigint' }).notNull(),
  revisions_json: text('revisions_json').notNull(), allow_projects: boolean('allow_projects').notNull().default(false),
  allow_external: boolean('allow_external').notNull().default(false), created_by: bigint('created_by', { mode: 'bigint' }).notNull(),
  created_at: text('created_at').notNull(), revoked_at: text('revoked_at'), revoked_by: bigint('revoked_by', { mode: 'bigint' }),
}, t => [...codeConstraints('skill_shares', t), index('idx_skill_shares_target').on(t.target_type, t.target_id),
  index('idx_skill_shares_skill').on(t.skill_id), check('ck_skill_shares_target', sql`${t.target_type} in ('team', 'project')`)]);
export const projectSkillStates = pgTable('project_skill_states', {
  project_id: bigint('project_id', { mode: 'bigint' }).primaryKey(), generation: integer('generation').notNull().default(0),
}, t => [check('ck_project_skill_generation', sql`${t.generation} >= 0`)]);
export const projectSkillInstallations = pgTable('project_skill_installations', {
  id: identityId(), project_id: bigint('project_id', { mode: 'bigint' }).notNull(), skill_id: bigint('skill_id', { mode: 'bigint' }).notNull(),
  revision: integer('revision').notNull(), alias: text('alias').notNull(), enabled: boolean('enabled').notNull(),
  updated_by: bigint('updated_by', { mode: 'bigint' }).notNull(), updated_at: text('updated_at').notNull(),
}, t => [uniqueIndex('uq_project_skill_installation').on(t.project_id, t.skill_id), uniqueIndex('uq_project_skill_alias').on(t.project_id, t.alias),
  check('ck_project_skill_revision', sql`${t.revision} > 0`)]);
export const runSkillManifests = pgTable('run_skill_manifests', {
  run_id: bigint('run_id', { mode: 'bigint' }).primaryKey(), manifest_json: text('manifest_json').notNull(), created_at: text('created_at').notNull(),
});

/** Candidate packages are isolated from business entities until an explicit reviewed plan is applied. */
export const intakeBatches = pgTable('intake_batches', {
  id: identityId(), code: publicCode(), project_id: bigint('project_id', { mode: 'bigint' }).notNull(),
  repository_id: bigint('repository_id', { mode: 'bigint' }), namespace: text('namespace').notNull(),
  created_by: bigint('created_by', { mode: 'bigint' }).notNull(), source_json: text('source_json').notNull(),
  payload_hash: text('payload_hash').notNull(), submit_key: text('submit_key').notNull(), submit_hash: text('submit_hash').notNull(),
  status: text('status', { enum: ['draft', 'ready', 'applying', 'applied', 'partial', 'cancelled', 'stopped'] }).notNull(),
  revision: integer('revision').notNull().default(1), plan_hash: text('plan_hash'),
  profile: text('profile', { enum: ['pilot', 'enterprise'] }),
  quality_rule_version: text('quality_rule_version'), quality_report_json: text('quality_report_json'), frozen_quality_json: text('frozen_quality_json'),
  stop_requested: boolean('stop_requested').notNull().default(false),
  created_at: text('created_at').notNull(), updated_at: text('updated_at').notNull(),
}, t => [...codeConstraints('intake_batches', t), index('idx_intake_batches_project').on(t.project_id),
  uniqueIndex('uq_intake_batches_submit').on(t.project_id, t.created_by, t.submit_key),
  check('ck_intake_batches_status', sql`${t.status} in ('draft','ready','applying','applied','partial','cancelled','stopped')`),
  check('ck_intake_batches_profile', sql`${t.profile} is null or ${t.profile} in ('pilot','enterprise')`),
  check('ck_intake_batches_revision', sql`${t.revision} > 0`)]);
export const intakeItems = pgTable('intake_items', {
  id: identityId(), batch_id: bigint('batch_id', { mode: 'bigint' }).notNull(), item_key: text('item_key').notNull(),
  kind: text('kind').notNull(), item_json: text('item_json').notNull(), decision_json: text('decision_json'),
  status: text('status', { enum: ['pending', 'applied', 'bound', 'skipped', 'failed', 'blocked'] }).notNull().default('pending'),
  target_code: text('target_code'), error: text('error'),
}, t => [uniqueIndex('uq_intake_items_key').on(t.batch_id, t.item_key),
  check('ck_intake_items_kind', sql`${t.kind} in ('module','feature','requirement_document','requirement','architecture')`),
  check('ck_intake_items_status', sql`${t.status} in ('pending','applied','bound','skipped','failed','blocked')`)]);
export const intakeBindings = pgTable('intake_bindings', {
  id: identityId(), project_id: bigint('project_id', { mode: 'bigint' }).notNull(), repository_id: bigint('repository_id', { mode: 'bigint' }),
  namespace: text('namespace').notNull(), kind: text('kind').notNull(), source_key: text('source_key').notNull(),
  target_code: text('target_code').notNull(), target_fingerprint: text('target_fingerprint').notNull(),
  batch_id: bigint('batch_id', { mode: 'bigint' }).notNull(), created_at: text('created_at').notNull(),
}, t => [uniqueIndex('uq_intake_bindings_source').on(t.project_id, t.repository_id, t.namespace, t.kind, t.source_key),
  uniqueIndex('uq_intake_bindings_material_source').on(t.project_id, t.namespace, t.kind, t.source_key).where(sql`${t.repository_id} is null`)]);
export const intakeAttempts = pgTable('intake_attempts', {
  id: identityId(), batch_id: bigint('batch_id', { mode: 'bigint' }).notNull(), idempotency_key: text('idempotency_key').notNull(),
  plan_hash: text('plan_hash').notNull(), principal_id: bigint('principal_id', { mode: 'bigint' }).notNull(),
  status: text('status', { enum: ['running', 'completed', 'stopped'] }).notNull(),
  results_json: text('results_json').notNull().default('[]'), created_at: text('created_at').notNull(), finished_at: text('finished_at'),
}, t => [uniqueIndex('uq_intake_attempts_request').on(t.batch_id, t.idempotency_key),
  uniqueIndex('uq_intake_attempts_running').on(t.batch_id).where(sql`${t.status} = 'running'`),
  check('ck_intake_attempts_status', sql`${t.status} in ('running','completed','stopped')`)]);

/** Anonymous authentication observations are separate from principal-required domain audits. */
export const authSecurityEvents = pgTable('auth_security_events', {
  id: identityId(),
  occurred_at: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  kind: text('kind', { enum: ['login_failed', 'locked', 'unlocked'] }).notNull(),
  reason: text('reason', { enum: ['invalid_credentials', 'locked', 'rate_limited', 'failure_limit', 'expired', 'password_changed', 'local_admin_reset'] }).notNull(),
  principal_id: bigint('principal_id', { mode: 'bigint' }),
  account_hash: text('account_hash').notNull(),
  ip_hash: text('ip_hash'),
}, t => [
  index('idx_auth_security_time').on(t.occurred_at),
  index('idx_auth_security_account_time').on(t.account_hash, t.occurred_at),
  index('idx_auth_security_ip_time').on(t.ip_hash, t.occurred_at),
  check('ck_auth_security_kind', sql`${t.kind} in ('login_failed', 'locked', 'unlocked')`),
  check('ck_auth_security_reason', sql`${t.reason} in ('invalid_credentials','locked','rate_limited','failure_limit','expired','password_changed','local_admin_reset')`),
  check('ck_auth_security_account_hash', sql`${t.account_hash} ~ '^[a-f0-9]{64}$'`),
  check('ck_auth_security_ip_hash', sql`${t.ip_hash} is null or ${t.ip_hash} ~ '^[a-f0-9]{64}$'`),
]);

/** Immutable code projections are separate from document Agent jobs and intake approval. */
export const codeUnderstandingRuns = pgTable('code_understanding_runs', {
  id: identityId(), code: publicCode(), project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id, { onDelete: 'restrict' }),
  repository_id: bigint('repository_id', { mode: 'bigint' }).notNull().references(() => projectRepositories.id, { onDelete: 'restrict' }),
  created_by: bigint('created_by', { mode: 'bigint' }).notNull().references(() => users.id, { onDelete: 'restrict' }),
  request_key: text('request_key').notNull(), request_hash: text('request_hash').notNull(), request_json: text('request_json').notNull(),
  status: text('status').notNull(), revision: integer('revision').notNull().default(0), snapshot_json: text('snapshot_json'),
  artifact_json: text('artifact_json'), artifact_sha256: text('artifact_sha256'), message: text('message'), created_at: text('created_at').notNull(), updated_at: text('updated_at').notNull(),
}, t => [...codeConstraints('code_understanding_runs', t), uniqueIndex('uq_code_runs_request').on(t.project_id, t.created_by, t.request_key), index('idx_code_runs_project').on(t.project_id),
  check('ck_code_runs_status', sql`${t.status} in ('preparing','indexing','awaiting_agent','validating','uploading','succeeded','failed','cancelled')`), check('ck_code_runs_revision', sql`${t.revision} >= 0`)]);

export const codeUnderstandingViews = pgTable('code_understanding_views', {
  id: identityId(), code: publicCode(), project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id, { onDelete: 'restrict' }),
  kind: text('kind', { enum: ['commit', 'draft'] }).notNull(), selections_json: text('selections_json').notNull(), content_hash: text('content_hash').notNull(),
  created_by: bigint('created_by', { mode: 'bigint' }).notNull().references(() => users.id, { onDelete: 'restrict' }), created_at: text('created_at').notNull(),
}, t => [...codeConstraints('code_understanding_views', t), uniqueIndex('uq_code_views_content').on(t.project_id, t.content_hash), check('ck_code_views_kind', sql`${t.kind} in ('commit','draft')`)]);

export const codeUnderstandingSelections = pgTable('code_understanding_selections', {
  id: identityId(), project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id, { onDelete: 'restrict' }),
  kind: text('kind', { enum: ['commit', 'draft'] }).notNull(), view_code: varchar('view_code', { length: 20 }).notNull().references(() => codeUnderstandingViews.code, { onDelete: 'restrict' }),
  selected_by: bigint('selected_by', { mode: 'bigint' }).notNull().references(() => users.id, { onDelete: 'restrict' }), selected_at: text('selected_at').notNull(),
}, t => [index('idx_code_selections_project').on(t.project_id, t.kind), check('ck_code_selections_kind', sql`${t.kind} in ('commit','draft')`)]);

/** Cumulative source excerpt budget for identical bytes, across analysis runs. */
export const codeUnderstandingExcerptBudgets = pgTable('code_understanding_excerpt_budgets', {
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id, { onDelete: 'restrict' }),
  file_sha256: text('file_sha256').notNull(), claims_json: text('claims_json').notNull(),
}, t => [primaryKey({ columns: [t.project_id, t.file_sha256] })]);

/** Durable server jobs; one active execution per project repository, with fenced leases. */
export const codeHostedAnalysisJobs = pgTable('code_hosted_analysis_jobs', {
  id: identityId(), code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id, { onDelete: 'restrict' }),
  repository_id: bigint('repository_id', { mode: 'bigint' }).notNull().references(() => projectRepositories.id, { onDelete: 'restrict' }),
  requester_id: bigint('requester_id', { mode: 'bigint' }).notNull().references(() => users.id, { onDelete: 'restrict' }),
  request_key: text('request_key').notNull(), request_hash: text('request_hash').notNull(),
  source_remote_url: text('source_remote_url').notNull(), source_branch: text('source_branch').notNull(),
  status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed'] }).notNull().default('queued'),
  run_code: varchar('run_code', { length: 20 }).references(() => codeUnderstandingRuns.code, { onDelete: 'restrict' }),
  executor_id: text('executor_id'), execution_token: text('execution_token'), lease_expires_at: text('lease_expires_at'), completion_token_hash: text('completion_token_hash'),
  execution_metadata_json: text('execution_metadata_json'), error: text('error'),
  created_at: text('created_at').notNull(), updated_at: text('updated_at').notNull(),
}, t => [...codeConstraints('code_hosted_analysis_jobs', t),
  uniqueIndex('uq_code_hosted_request').on(t.project_id, t.requester_id, t.request_key, t.repository_id),
  uniqueIndex('uq_code_hosted_active_repository').on(t.repository_id).where(sql`${t.status} in ('queued','running')`),
  uniqueIndex('uq_code_hosted_run').on(t.run_code), index('idx_code_hosted_queue').on(t.status, t.id),
  check('ck_code_hosted_status', sql`${t.status} in ('queued','running','succeeded','failed')`),
  check('ck_code_hosted_lease', sql`(${t.status} = 'running' and ${t.executor_id} is not null and ${t.execution_token} is not null and ${t.lease_expires_at} is not null) or (${t.status} <> 'running' and ${t.execution_token} is null and ${t.lease_expires_at} is null)`),
]);

/** Private conversation inbox; payload access is restricted to the submitting owner. */
export const memoryCaptureJobs = pgTable('memory_capture_jobs', {
  id: identityId(), code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  session_key: text('session_key').notNull(), event_key: text('event_key').notNull(),
  source_hash: text('source_hash').notNull(), payload_json: text('payload_json').notNull(),
  status: text('status', { enum: ['pending', 'processing', 'completed', 'needs_clarification', 'skipped', 'failed'] }).notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  lease_until: timestamp('lease_until', { withTimezone: true }), result_json: text('result_json'),
  last_error_code: text('last_error_code'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [...codeConstraints('memory_capture_jobs', t),
  uniqueIndex('uq_memory_capture_jobs_event').on(t.project_id, t.principal_id, t.session_key, t.event_key),
  index('idx_memory_capture_jobs_delivery').on(t.status, t.lease_until, t.id),
  check('ck_memory_capture_jobs_status', sql`${t.status} IN ('pending','processing','completed','needs_clarification','skipped','failed')`),
  check('ck_memory_capture_jobs_attempts', sql`${t.attempts} >= 0`),
]);

export const memoryCaptureReceipts = pgTable('memory_capture_receipts', {
  id: identityId(),
  code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  topic_id: bigint('topic_id', { mode: 'bigint' }).references(() => requirementTopics.id),
  requirement_id: bigint('requirement_id', { mode: 'bigint' }).references(() => requirements.id),
  session_key: text('session_key').notNull(),
  event_key: text('event_key').notNull(),
  source_hash: text('source_hash').notNull(),
  base_revision: integer('base_revision'),
  head_after: varchar('head_after', { length: 20 }),
  revision_after: integer('revision_after'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('memory_capture_receipts', t),
  uniqueIndex('uq_memory_capture_event').on(t.project_id, t.principal_id, t.session_key, t.event_key),
  index('idx_memory_receipts_binding').on(t.project_id, t.topic_id, t.requirement_id),
  check('ck_memory_receipts_binding', sql`(${t.topic_id} IS NULL AND ${t.requirement_id} IS NULL AND ${t.base_revision} IS NULL AND ${t.revision_after} IS NULL AND ${t.head_after} IS NULL) OR (${t.topic_id} IS NOT NULL AND ${t.requirement_id} IS NOT NULL AND ${t.base_revision} IS NOT NULL AND ${t.revision_after} IS NOT NULL)`),
]);

export const memoryFragments = pgTable('memory_fragments', {
  id: identityId(),
  code: publicCode(),
  receipt_id: bigint('receipt_id', { mode: 'bigint' }).notNull().references(() => memoryCaptureReceipts.id),
  state: text('state', { enum: ['discussed', 'confirmed', 'preference'] }).notNull(),
  applicability: text('applicability', { enum: ['account', 'project'] }).notNull().default('project'),
  text: text('text').notNull(),
  entry_id: bigint('entry_id', { mode: 'bigint' }).references(() => requirementTopicEntries.id),
  adopted_from_id: bigint('adopted_from_id', { mode: 'bigint' }),
  root_id: bigint('root_id', { mode: 'bigint' }),
  supersedes_id: bigint('supersedes_id', { mode: 'bigint' }),
  revision: integer('revision').notNull().default(1),
  withdrawn_at: timestamp('withdrawn_at', { withTimezone: true }),
  withdrawn_by: bigint('withdrawn_by', { mode: 'bigint' }).references(() => users.id),
  change_reason: text('change_reason'),
  search_tsv: tsvector('search_tsv'),
  last_verified_at: timestamp('last_verified_at', { withTimezone: true }).notNull().defaultNow(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('memory_fragments', t),
  index('idx_memory_fragments_receipt').on(t.receipt_id),
  index('idx_memory_fragments_search_tsv').using('gin', t.search_tsv),
  uniqueIndex('uq_memory_fragments_entry').on(t.entry_id),
  foreignKey({ columns: [t.adopted_from_id], foreignColumns: [t.id] }),
  foreignKey({ columns: [t.root_id], foreignColumns: [t.id] }),
  foreignKey({ columns: [t.supersedes_id], foreignColumns: [t.id] }),
  uniqueIndex('uq_memory_fragments_revision').on(sql`coalesce(${t.root_id}, ${t.id})`, t.revision),
  uniqueIndex('uq_memory_fragments_supersedes').on(t.supersedes_id),
  index('idx_memory_fragments_root').on(t.root_id),
  check('ck_memory_fragments_state', sql`${t.state} IN ('discussed','confirmed','preference')`),
  check('ck_memory_fragments_applicability', sql`${t.applicability} IN ('account','project') AND (${t.applicability} = 'project' OR ${t.state} = 'preference')`),
  check('ck_memory_fragments_entry', sql`${t.state} <> 'confirmed' OR ${t.entry_id} IS NOT NULL`),
  check('ck_memory_fragments_preference_entry', sql`${t.state} <> 'preference' OR ${t.entry_id} IS NULL`),
  check('ck_memory_fragments_revision', sql`(${t.root_id} IS NULL AND ${t.supersedes_id} IS NULL AND ${t.revision} = 1) OR (${t.state} = 'preference' AND ${t.root_id} IS NOT NULL AND ${t.supersedes_id} IS NOT NULL AND ${t.revision} > 1)`),
  check('ck_memory_fragments_withdrawal', sql`(${t.withdrawn_at} IS NULL) = (${t.withdrawn_by} IS NULL) AND (${t.withdrawn_at} IS NULL OR ${t.state} = 'preference')`),
  check('ck_memory_fragments_source', sql`(${t.state} = 'confirmed') = (${t.adopted_from_id} IS NOT NULL)`),
]);

/** Derived directory entries only: original project material stays in its native tables. */
export const projectMaterialIndexVersions = pgTable('project_material_index_versions', {
  id: identityId(), code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  source_kind: text('source_kind', { enum: ['project', 'requirement', 'architecture', 'testing'] }).notNull(),
  object_code: varchar('object_code', { length: 20 }).notNull(),
  revision: integer('revision').notNull(), revision_code: varchar('revision_code', { length: 20 }).notNull(),
  metadata_hash: varchar('metadata_hash', { length: 64 }).notNull(),
  source_citation: varchar('source_citation', { length: 20 }).notNull(),
  path: text('path').notNull(), title: text('title').notNull(), summary: text('summary').notNull(),
  summary_origin: text('summary_origin', { enum: ['authored', 'excerpt', 'title'] }).notNull(),
  text_searchable: boolean('text_searchable').notNull(),
  search_tsv: tsvector('search_tsv'),
  active: boolean('active').notNull().default(true),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  retired_at: timestamp('retired_at', { withTimezone: true }),
}, t => [
  ...codeConstraints('project_material_index_versions', t),
  index('idx_project_material_index_versions_project').on(t.project_id, t.active),
  index('idx_project_material_index_search_tsv').using('gin', t.search_tsv).where(sql`${t.active}`),
  uniqueIndex('uq_project_material_index_versions_current').on(t.project_id, t.source_kind, t.object_code).where(sql`${t.active}`),
  check('ck_project_material_index_versions_kind', sql`${t.source_kind} IN ('project','requirement','architecture','testing')`),
  check('ck_project_material_index_versions_revision', sql`${t.revision} > 0`),
  check('ck_project_material_index_versions_summary_origin', sql`${t.summary_origin} IN ('authored','excerpt','title')`),
  check('ck_project_material_index_versions_bounds', sql`char_length(${t.title}) <= 256 AND char_length(${t.summary}) <= 600 AND char_length(${t.path}) <= 2048`),
]);

/** System maintenance has its own audit identity; it never impersonates a member click. */
export const projectMaterialIndexEvents = pgTable('project_material_index_events', {
  id: identityId(), project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  actor_kind: text('actor_kind').notNull().default('system'), action: text('action').notNull(),
  payload: text('payload').notNull(), created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('idx_project_material_index_events_project').on(t.project_id, t.id),
  check('ck_project_material_index_events_actor', sql`${t.actor_kind} = 'system'`)]);

export const memoryProjectionJobs = pgTable('memory_projection_jobs', {
  id: identityId(),
  fragment_id: bigint('fragment_id', { mode: 'bigint' }).references(() => memoryFragments.id),
  project_document_revision_id: bigint('project_document_revision_id', { mode: 'bigint' }).references(() => projectDocumentRevisions.id),
  material_index_id: bigint('material_index_id', { mode: 'bigint' }).references(() => projectMaterialIndexVersions.id),
  engine: text('engine', { enum: ['openviking', 'tencent'] }).notNull(),
  status: text('status', { enum: ['pending', 'processing', 'synced', 'needs_reconcile'] }).notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  external_ref: text('external_ref'),
  lease_until: timestamp('lease_until', { withTimezone: true }),
  last_error: text('last_error'),
  operation: text('operation', { enum: ['upsert', 'delete'] }).notNull().default('upsert'),
  generation: integer('generation').notNull().default(1),
}, t => [
  uniqueIndex('uq_memory_projection_jobs_fragment').on(t.fragment_id),
  uniqueIndex('uq_memory_projection_jobs_document_revision').on(t.project_document_revision_id),
  uniqueIndex('uq_memory_projection_jobs_material_index').on(t.material_index_id),
  index('idx_memory_projection_jobs_delivery').on(t.status, t.lease_until, t.id),
  check('ck_memory_projection_jobs_engine', sql`${t.engine} IN ('openviking','tencent')`),
  check('ck_memory_projection_jobs_status', sql`${t.status} IN ('pending','processing','synced','needs_reconcile')`),
  check('ck_memory_projection_jobs_source', sql`num_nonnulls(${t.fragment_id},${t.project_document_revision_id},${t.material_index_id}) = 1`),
  check('ck_memory_projection_jobs_document_engine', sql`${t.project_document_revision_id} IS NULL OR ${t.engine} = 'tencent'`),
  check('ck_memory_projection_jobs_material_engine', sql`${t.material_index_id} IS NULL OR ${t.engine} = 'tencent'`),
  check('ck_memory_projection_jobs_operation', sql`${t.operation} IN ('upsert','delete')`),
  check('ck_memory_projection_jobs_generation', sql`${t.generation} > 0`),
]);

/** Project-owned resource lifecycle. Engine credentials remain server-side. */
export const projectMemoryBindings = pgTable('project_memory_bindings', {
  id: identityId(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  enabled: boolean('enabled').notNull().default(true),
  state: text('state', { enum: ['provisioning', 'ready', 'failed'] }).notNull().default('provisioning'),
  generation: integer('generation').notNull().default(1),
  wiki_id: text('wiki_id'),
  engine_team_id: text('engine_team_id'),
  engine_user_id: text('engine_user_id'),
  semantic_agent_id: text('semantic_agent_id'),
  provision_lease_until: timestamp('provision_lease_until', { withTimezone: true }),
  last_error: text('last_error'),
  updated_by: bigint('updated_by', { mode: 'bigint' }).references(() => users.id),
  updated_source: text('updated_source', { enum: ['member', 'system'] }).notNull().default('member'),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('uq_project_memory_bindings_project').on(t.project_id),
  uniqueIndex('uq_project_memory_bindings_wiki').on(t.wiki_id),
  check('ck_project_memory_bindings_state', sql`${t.state} IN ('provisioning','ready','failed')`),
  check('ck_project_memory_bindings_generation', sql`${t.generation} > 0`),
  check('ck_project_memory_bindings_ready', sql`${t.state} <> 'ready' OR (${t.wiki_id} IS NOT NULL AND ${t.engine_team_id} IS NOT NULL AND ${t.engine_user_id} IS NOT NULL)`),
  check('ck_project_memory_bindings_lease', sql`(${t.state} = 'provisioning' AND ${t.enabled}) OR ${t.provision_lease_until} IS NULL`),
  check('ck_project_memory_bindings_actor', sql`(${t.updated_source} = 'system' AND ${t.updated_by} IS NULL) OR (${t.updated_source} = 'member' AND ${t.updated_by} IS NOT NULL)`),
]);

/** Normalized hashes of withdrawn items so automatic capture never resurrects them. */
export const memoryRevocations = pgTable('memory_revocations', {
  id: identityId(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  scope: text('scope', { enum: ['project', 'personal'] }).notNull(),
  applicability: text('applicability', { enum: ['account', 'project'] }).notNull().default('project'),
  normalized_hash: varchar('normalized_hash', { length: 64 }).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('uq_memory_revocations_project').on(t.project_id, t.principal_id, t.scope, t.normalized_hash).where(sql`${t.applicability} = 'project'`),
  uniqueIndex('uq_memory_revocations_account').on(t.principal_id, t.scope, t.normalized_hash).where(sql`${t.applicability} = 'account'`),
  check('ck_memory_revocations_scope', sql`${t.scope} IN ('project','personal')`),
  check('ck_memory_revocations_applicability', sql`${t.applicability} IN ('account','project') AND (${t.applicability} = 'project' OR ${t.scope} = 'personal')`),
  check('ck_memory_revocations_hash', sql`${t.normalized_hash} ~ '^[0-9a-f]{64}$'`),
]);

/** Read-only citation-conserved evolution digest; never mutates authoritative documents or decisions. */
export const projectMemoryDigests = pgTable('project_memory_digests', {
  id: identityId(),
  code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  period_start: timestamp('period_start', { withTimezone: true }).notNull(),
  period_end: timestamp('period_end', { withTimezone: true }).notNull(),
  summary_text: text('summary_text').notNull(),
  cited_sources: text('cited_sources').notNull(),
  search_tsv: tsvector('search_tsv').notNull(),
  active: boolean('active').notNull().default(true),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('project_memory_digests', t),
  index('idx_project_memory_digests_active').on(t.project_id, t.id).where(sql`${t.active}`),
  index('idx_project_memory_digests_search_tsv').using('gin', t.search_tsv).where(sql`${t.active}`),
  check('ck_project_memory_digests_period', sql`${t.period_end} >= ${t.period_start}`),
  check('ck_project_memory_digests_bounds', sql`char_length(${t.summary_text}) <= 4000`),
]);

/** Short-lived capability state. Never store source bodies or raw receipts. */
export const memoryReadTurns = pgTable('memory_read_turns', {
  id: identityId(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  authorization_hash: varchar('authorization_hash', { length: 64 }).notNull(),
  receipt_hash: varchar('receipt_hash', { length: 64 }).notNull(),
  previous_receipt_hash: varchar('previous_receipt_hash', { length: 64 }),
  goal: text('goal', { enum: ['diagnosis', 'release', 'format', 'context', 'general'] }).notNull(),
  status: text('status', { enum: ['continue', 'finished', 'clarify', 'budget_exhausted'] }).notNull(),
  remaining_calls: integer('remaining_calls').notNull(),
  remaining_chars: integer('remaining_chars').notNull(),
  metadata: jsonb('metadata').$type<{
    queryHashes: string[]; evidenceHashes: string[]; gaps: string[]; expanded: string[]; actions: string[];
    consecutiveDuplicates?: number;
    proof?: Partial<Record<'project_original' | 'personal_preference', string | null>>;
  }>().notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
}, t => [
  uniqueIndex('uq_memory_read_turns_receipt').on(t.receipt_hash),
  index('idx_memory_read_turns_previous_receipt').on(t.previous_receipt_hash),
  index('idx_memory_read_turns_expiry').on(t.expires_at, t.id),
  check('ck_memory_read_turns_goal', sql`${t.goal} IN ('diagnosis', 'release', 'format', 'context', 'general')`),
  check('ck_memory_read_turns_status', sql`${t.status} IN ('continue', 'finished', 'clarify', 'budget_exhausted')`),
  check('ck_memory_read_turns_budget', sql`${t.remaining_calls} BETWEEN 0 AND 8 AND ${t.remaining_chars} BETWEEN 0 AND 8000`),
  check('ck_memory_read_turns_metadata', sql`jsonb_typeof(${t.metadata}) = 'object' AND octet_length(${t.metadata}::text) <= 32000`),
]);

export const memoryExperiences = pgTable('memory_experiences', {
  id: identityId(),
  code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  owner_id: bigint('owner_id', { mode: 'bigint' }).notNull().references(() => users.id),
  scope: text('scope', { enum: ['personal', 'project'] }).notNull(),
  reconcile_after: timestamp('reconcile_after', { withTimezone: true }),
}, t => [
  ...codeConstraints('memory_experiences', t),
  index('idx_memory_experiences_scope').on(t.project_id, t.scope, t.owner_id, t.id),
  index('idx_memory_experiences_reconcile').on(t.reconcile_after, t.id).where(sql`${t.reconcile_after} IS NOT NULL`),
  check('ck_memory_experiences_scope', sql`${t.scope} IN ('personal', 'project')`),
]);

export const memoryExperienceRevisions = pgTable('memory_experience_revisions', {
  id: identityId(),
  code: publicCode(),
  experience_id: bigint('experience_id', { mode: 'bigint' }).notNull().references(() => memoryExperiences.id, { onDelete: 'cascade' }),
  revision: integer('revision').notNull(),
  created_by: bigint('created_by', { mode: 'bigint' }).references(() => users.id),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  state: text('state', { enum: ['clue', 'verified', 'needs_review', 'withdrawn'] }).notNull(),
  conditions: jsonb('conditions').$type<{ system: string; version: string; symptom: string }>().notNull(),
  condition_key: varchar('condition_key', { length: 64 }).notNull(),
  fingerprint: varchar('fingerprint', { length: 64 }).notNull(),
  recommendation: text('recommendation').notNull(),
  observation: text('observation').notNull(),
  managed: boolean('managed').notNull().default(false),
  counterexample_pending: boolean('counterexample_pending').notNull().default(false),
  independent_count: integer('independent_count').notNull(),
  review_at: timestamp('review_at', { withTimezone: true }).notNull(),
  cause: text('cause', { enum: ['propose', 'record', 'correct', 'withdraw', 'restore', 'reconcile'] }).notNull(),
  reason: text('reason'),
}, t => [
  ...codeConstraints('memory_experience_revisions', t),
  uniqueIndex('uq_memory_experience_revisions_number').on(t.experience_id, t.revision),
  index('idx_memory_experience_revisions_fingerprint').on(t.fingerprint, t.experience_id),
  index('idx_memory_experience_revisions_conditions').on(t.condition_key, t.experience_id),
  check('ck_memory_experience_revisions_state', sql`${t.state} IN ('clue', 'verified', 'needs_review', 'withdrawn')`),
  check('ck_memory_experience_revisions_cause', sql`${t.cause} IN ('propose', 'record', 'correct', 'withdraw', 'restore', 'reconcile')`),
  check('ck_memory_experience_revisions_bounds', sql`${t.revision} > 0 AND ${t.independent_count} BETWEEN 0 AND 32 AND char_length(${t.recommendation}) <= 800 AND char_length(${t.observation}) <= 800 AND char_length(${t.reason}) <= 500`),
]);

export const memoryExperienceEvidence = pgTable('memory_experience_evidence', {
  id: identityId(),
  revision_id: bigint('revision_id', { mode: 'bigint' }).notNull().references(() => memoryExperienceRevisions.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['memory', 'test_result'] }).notNull(),
  source: varchar('source', { length: 20 }).notNull(),
  quote: text('quote').notNull(),
  outcome: text('outcome', { enum: ['support', 'contradict'] }).notNull(),
  source_version: text('source_version').notNull(),
}, t => [
  uniqueIndex('uq_memory_experience_evidence_source').on(t.revision_id, t.kind, t.source, t.outcome),
  check('ck_memory_experience_evidence_kind', sql`${t.kind} IN ('memory', 'test_result')`),
  check('ck_memory_experience_evidence_outcome', sql`${t.outcome} IN ('support', 'contradict')`),
  check('ck_memory_experience_evidence_bounds', sql`${t.source} ~ '^[0-9A-HJKMNP-TV-Z]{20}$' AND char_length(${t.quote}) BETWEEN 1 AND 600 AND char_length(${t.source_version}) BETWEEN 1 AND 256`),
]);

export const memoryExperienceEvents = pgTable('memory_experience_events', {
  id: identityId(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  event_key: varchar('event_key', { length: 160 }).notNull(),
  payload_hash: varchar('payload_hash', { length: 64 }).notNull(),
  revision_id: bigint('revision_id', { mode: 'bigint' }).notNull().references(() => memoryExperienceRevisions.id, { onDelete: 'cascade' }),
}, t => [
  uniqueIndex('uq_memory_experience_events_key').on(t.project_id, t.principal_id, t.event_key),
  index('idx_memory_experience_events_revision').on(t.revision_id),
]);

/** Deterministic per-revision Wiki link extraction cache; PG-first, zero external engine dependency. */
export const projectMaterialWikiExtractions = pgTable('project_material_wiki_extractions', {
  id: identityId(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  source_kind: text('source_kind', { enum: ['project', 'requirement', 'architecture', 'testing'] }).notNull(),
  object_code: varchar('object_code', { length: 20 }).notNull(),
  revision: integer('revision').notNull(),
  revision_code: varchar('revision_code', { length: 20 }).notNull(),
  links_json: jsonb('links_json').$type<Array<{
    targetKind: 'path' | 'code' | 'title' | 'route';
    materialSourceKind?: 'project' | 'requirement' | 'architecture' | 'testing';
    routeProjectCode?: string;
    target: string;
    anchor?: string;
    line: number;
    excerpt: string;
    truncated?: boolean;
  }>>().notNull().default([]),
  extracted_at: timestamp('extracted_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('uq_project_material_wiki_extractions_revision').on(t.project_id, t.source_kind, t.revision_code),
  index('idx_project_material_wiki_extractions_project').on(t.project_id, t.source_kind, t.object_code),
  check('ck_project_material_wiki_extractions_kind', sql`${t.source_kind} IN ('project', 'requirement', 'architecture', 'testing')`),
  check('ck_project_material_wiki_extractions_codes', sql`${t.object_code} ~ '^[0-9A-HJKMNP-TV-Z]{20}$' AND ${t.revision_code} ~ '^[0-9A-HJKMNP-TV-Z]{20}$'`),
  check('ck_project_material_wiki_extractions_revision', sql`${t.revision} > 0`),
  check('ck_project_material_wiki_extractions_links', sql`jsonb_typeof(${t.links_json}) = 'array' AND octet_length(${t.links_json}::text) <= 65536`),
]);

/** Member-curated typed Wiki knowledge links bound to stable object codes (survive revisions). */
export const projectWikiLinks = pgTable('project_wiki_links', {
  id: identityId(),
  code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  source_kind: text('source_kind', { enum: ['material_project', 'material_requirement', 'material_architecture', 'material_testing', 'topic_decision', 'project_experience', 'project_digest'] }).notNull(),
  source_code: varchar('source_code', { length: 20 }).notNull(),
  target_kind: text('target_kind', { enum: ['material_project', 'material_requirement', 'material_architecture', 'material_testing', 'topic_decision', 'project_experience', 'project_digest'] }).notNull(),
  target_code: varchar('target_code', { length: 20 }).notNull(),
  relation_type: text('relation_type', { enum: ['depends_on', 'relates_to', 'elaborates', 'verifies', 'contradicts', 'supersedes'] }).notNull(),
  note: text('note'),
  source_observed_revision: integer('source_observed_revision'),
  target_observed_revision: integer('target_observed_revision'),
  created_by: bigint('created_by', { mode: 'bigint' }).notNull().references(() => users.id),
  updated_by: bigint('updated_by', { mode: 'bigint' }).notNull().references(() => users.id),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  archived_at: timestamp('archived_at', { withTimezone: true }),
}, t => [
  ...codeConstraints('project_wiki_links', t),
  uniqueIndex('uq_project_wiki_links_active').on(t.project_id, t.source_kind, t.source_code, t.target_kind, t.target_code, t.relation_type).where(sql`${t.archived_at} IS NULL`),
  index('idx_project_wiki_links_project_active').on(t.project_id, t.id).where(sql`${t.archived_at} IS NULL`),
  check('ck_project_wiki_links_source_kind', sql`${t.source_kind} IN ('material_project', 'material_requirement', 'material_architecture', 'material_testing', 'topic_decision', 'project_experience', 'project_digest')`),
  check('ck_project_wiki_links_target_kind', sql`${t.target_kind} IN ('material_project', 'material_requirement', 'material_architecture', 'material_testing', 'topic_decision', 'project_experience', 'project_digest')`),
  check('ck_project_wiki_links_codes', sql`${t.source_code} ~ '^[0-9A-HJKMNP-TV-Z]{20}$' AND ${t.target_code} ~ '^[0-9A-HJKMNP-TV-Z]{20}$'`),
  check('ck_project_wiki_links_no_self_loop', sql`NOT (${t.source_kind} = ${t.target_kind} AND ${t.source_code} = ${t.target_code})`),
  check('ck_project_wiki_links_relation', sql`${t.relation_type} IN ('depends_on', 'relates_to', 'elaborates', 'verifies', 'contradicts', 'supersedes')`),
  check('ck_project_wiki_links_note', sql`${t.note} IS NULL OR char_length(${t.note}) <= 500`),
  check('ck_project_wiki_links_revisions', sql`(${t.source_observed_revision} IS NULL OR ${t.source_observed_revision} > 0) AND (${t.target_observed_revision} IS NULL OR ${t.target_observed_revision} > 0)`),
]);

const pluginBytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export const agentPlugins = pgTable('agent_plugins', {
  id: identityId(),
  code: publicCode(),
  scope_type: text('scope_type', { enum: ['platform', 'personal', 'project'] }).notNull(),
  kind: text('kind', { enum: ['hosted', 'virtual'] }).notNull(),
  principal_id: bigint('principal_id', { mode: 'bigint' }).references(() => users.id, { onDelete: 'restrict' }),
  project_id: bigint('project_id', { mode: 'bigint' }).references(() => projects.id, { onDelete: 'restrict' }),
  creator_principal_id: bigint('creator_principal_id', { mode: 'bigint' }).notNull().references(() => users.id, { onDelete: 'restrict' }),
  current_revision: integer('current_revision'),
  archived_at: text('archived_at'),
  skill_code: varchar('skill_code', { length: 20 }).references(() => skills.code, { onDelete: 'restrict' }),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
}, t => [
  ...codeConstraints('agent_plugins', t),
  index('idx_agent_plugins_scope').on(t.scope_type, t.project_id, t.principal_id),
  uniqueIndex('uq_agent_plugins_skill').on(t.skill_code),
  check('ck_agent_plugins_kind', sql`${t.kind} IN ('hosted','virtual')`),
  check('ck_agent_plugins_scope', sql`(
    (${t.scope_type} = 'platform' AND ${t.principal_id} IS NULL AND ${t.project_id} IS NULL) OR
    (${t.scope_type} = 'personal' AND ${t.principal_id} IS NOT NULL AND ${t.project_id} IS NULL) OR
    (${t.scope_type} = 'project' AND ${t.principal_id} IS NULL AND ${t.project_id} IS NOT NULL)
  ) AND (${t.skill_code} IS NULL OR ${t.scope_type} = 'platform')`),
  check('ck_agent_plugins_revision', sql`${t.current_revision} IS NULL OR ${t.current_revision} > 0`),
]);

export const agentPluginVersions = pgTable('agent_plugin_versions', {
  id: identityId(),
  plugin_id: bigint('plugin_id', { mode: 'bigint' }).notNull().references(() => agentPlugins.id, { onDelete: 'restrict' }),
  revision: integer('revision').notNull(),
  base_revision: integer('base_revision'),
  status: text('status', { enum: ['draft', 'pending', 'rejected', 'published', 'withdrawn'] }).notNull().default('draft'),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  version: text('version').notNull(),
  source_url: text('source_url'),
  source_commit: text('source_commit'),
  license: text('license'),
  change_summary: text('change_summary').notNull().default(''),
  review_reason: text('review_reason'),
  created_by: bigint('created_by', { mode: 'bigint' }).notNull().references(() => users.id, { onDelete: 'restrict' }),
  reviewed_by: bigint('reviewed_by', { mode: 'bigint' }).references(() => users.id, { onDelete: 'restrict' }),
  source_platform_version_id: bigint('source_platform_version_id', { mode: 'bigint' }),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
  published_at: text('published_at'),
}, t => [
  uniqueIndex('uq_agent_plugin_version_revision').on(t.plugin_id, t.revision),
  uniqueIndex('uq_agent_plugin_version_scope_id').on(t.plugin_id, t.id),
  index('idx_agent_plugin_version_source').on(t.source_platform_version_id),
  foreignKey({ name: 'fk_agent_plugin_version_source', columns: [t.source_platform_version_id], foreignColumns: [t.id] }).onDelete('restrict'),
  check('ck_agent_plugin_versions_revision', sql`${t.revision} > 0 AND (${t.base_revision} IS NULL OR ${t.base_revision} BETWEEN 1 AND ${t.revision} - 1)`),
  check('ck_agent_plugin_versions_status', sql`${t.status} IN ('draft','pending','rejected','published','withdrawn')`),
]);

export const agentPluginArtifacts = pgTable('agent_plugin_artifacts', {
  id: identityId(),
  filename: text('filename').notNull(),
  sha256: varchar('sha256', { length: 64 }).notNull(),
  size_bytes: integer('size_bytes').notNull(),
  bytes: pluginBytes('bytes').notNull(),
  created_at: text('created_at').notNull(),
}, t => [
  check('ck_agent_plugin_artifacts_sha', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  check('ck_agent_plugin_artifacts_size', sql`${t.size_bytes} BETWEEN 1 AND 26214400 AND octet_length(${t.bytes}) = ${t.size_bytes}`),
]);

export const agentPluginTargets = pgTable('agent_plugin_targets', {
  plugin_version_id: bigint('plugin_version_id', { mode: 'bigint' }).notNull().references(() => agentPluginVersions.id, { onDelete: 'cascade' }),
  host: text('host', { enum: ['codex', 'dsh', 'claudecode', 'antigravity'] }).notNull(),
  source_url: text('source_url'),
  installation_instructions: text('installation_instructions').notNull().default(''),
  host_version: text('host_version'),
  verified: boolean('verified').notNull().default(false),
  artifact_id: bigint('artifact_id', { mode: 'bigint' }).references(() => agentPluginArtifacts.id, { onDelete: 'restrict' }),
}, t => [
  primaryKey({ columns: [t.plugin_version_id, t.host] }),
  index('idx_agent_plugin_targets_artifact').on(t.artifact_id),
  check('ck_agent_plugin_targets_host', sql`${t.host} IN ('codex','dsh','claudecode','antigravity')`),
]);

export const agentPluginSaves = pgTable('agent_plugin_saves', {
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  plugin_id: bigint('plugin_id', { mode: 'bigint' }).notNull(),
  plugin_version_id: bigint('plugin_version_id', { mode: 'bigint' }).notNull(),
  created_at: text('created_at').notNull(),
}, t => [
  primaryKey({ columns: [t.principal_id, t.plugin_id] }),
  foreignKey({ name: 'fk_agent_plugin_save_version', columns: [t.plugin_id, t.plugin_version_id], foreignColumns: [agentPluginVersions.plugin_id, agentPluginVersions.id] }).onDelete('restrict'),
  index('idx_agent_plugin_saves_version').on(t.plugin_id, t.plugin_version_id),
]);

export const a2aThreads = pgTable('a2a_threads', {
  id: identityId(),
  code: publicCode(),
  a2a_context_id: text('a2a_context_id').notNull(),
  visibility: text('visibility', { enum: ['private', 'public'] }).notNull(),
  owner_principal_id: bigint('owner_principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  project_id: bigint('project_id', { mode: 'bigint' }).references(() => projects.id),
  task_id: bigint('task_id', { mode: 'bigint' }).references(() => tasks.id),
  topic_id: bigint('topic_id', { mode: 'bigint' }).references(() => requirementTopics.id),
  title: text('title').notNull(),
  status: text('status', { enum: ['active', 'awaiting_gate', 'awaiting_ruling', 'completed', 'rejected', 'expired'] }).notNull().default('active'),
  same_principal_self_check: boolean('same_principal_self_check').notNull().default(false),
  source_private_thread_id: bigint('source_private_thread_id', { mode: 'bigint' }),
  excerpt_published_thread_id: bigint('excerpt_published_thread_id', { mode: 'bigint' }),
  adopted_targets_json: jsonb('adopted_targets_json').$type<string[]>().notNull().default([]),
  base_snapshot: integer('base_snapshot'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('a2a_threads', t),
  uniqueIndex('uq_a2a_threads_context').on(t.a2a_context_id),
  foreignKey({ name: 'fk_a2a_threads_source_private', columns: [t.source_private_thread_id], foreignColumns: [t.id] }),
  foreignKey({ name: 'fk_a2a_threads_published', columns: [t.excerpt_published_thread_id], foreignColumns: [t.id] }),
  index('idx_a2a_threads_owner').on(t.owner_principal_id, t.updated_at),
  index('idx_a2a_threads_project').on(t.project_id, t.updated_at),
  index('idx_a2a_threads_task').on(t.task_id),
  check('ck_a2a_threads_scope', sql`(${t.visibility} = 'public' AND ${t.project_id} IS NOT NULL AND ${t.excerpt_published_thread_id} IS NULL)
    OR (${t.visibility} = 'private' AND ${t.project_id} IS NULL AND ${t.task_id} IS NULL AND ${t.topic_id} IS NULL AND ${t.source_private_thread_id} IS NULL)`),
  check('ck_a2a_threads_status', sql`${t.status} IN ('active','awaiting_gate','awaiting_ruling','completed','rejected','expired')`),
  check('ck_a2a_threads_excerpt_links', sql`${t.id} IS DISTINCT FROM ${t.source_private_thread_id} AND ${t.id} IS DISTINCT FROM ${t.excerpt_published_thread_id}`),
  check('ck_a2a_threads_adopted_targets', sql`jsonb_typeof(${t.adopted_targets_json}) = 'array' AND octet_length(${t.adopted_targets_json}::text) <= 4096`),
]);

export const a2aTasks = pgTable('a2a_tasks', {
  id: identityId(),
  code: publicCode(),
  a2a_task_id: text('a2a_task_id').notNull(),
  thread_id: bigint('thread_id', { mode: 'bigint' }).notNull().references(() => a2aThreads.id),
  requester_principal_id: bigint('requester_principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  requester_agent_id: bigint('requester_agent_id', { mode: 'bigint' }),
  target_principal_id: bigint('target_principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  target_agent_id: bigint('target_agent_id', { mode: 'bigint' }).notNull(),
  task_kind: text('task_kind', { enum: ['readonly_consult', 'write_delegation', 'upstream_drift', 'excerpt_publish'] }).notNull(),
  a2a_state: text('a2a_state', { enum: ['submitted', 'working', 'input-required', 'completed', 'failed', 'canceled', 'rejected'] }).notNull().default('submitted'),
  gate_status: text('gate_status', { enum: ['not_required', 'pending', 'approved', 'rejected'] }).notNull().default('not_required'),
  gate_note: text('gate_note'),
  gate_decided_by: bigint('gate_decided_by', { mode: 'bigint' }).references(() => users.id),
  gate_decided_at: timestamp('gate_decided_at', { withTimezone: true }),
  task_payload_json: jsonb('task_payload_json').$type<Record<string, unknown>>().notNull().default({}),
  unread_by_target: boolean('unread_by_target').notNull().default(true),
  inbox_cursor_id: bigint('inbox_cursor_id', { mode: 'bigint' }).notNull().default(0n),
  automatic_retry_at: timestamp('automatic_retry_at', { withTimezone: true }),
  automatic_session_id: bigint('automatic_session_id', { mode: 'bigint' }).references(() => agentDerivedSessions.id, { onDelete: 'set null' }),
  automatic_lease_until: timestamp('automatic_lease_until', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('a2a_tasks', t),
  uniqueIndex('uq_a2a_tasks_protocol_id').on(t.a2a_task_id),
  uniqueIndex('uq_a2a_tasks_id_thread').on(t.id, t.thread_id),
  foreignKey({ name: 'fk_a2a_tasks_requester_agent_owner', columns: [t.requester_agent_id, t.requester_principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  foreignKey({ name: 'fk_a2a_tasks_target_agent_owner', columns: [t.target_agent_id, t.target_principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  index('idx_a2a_tasks_inbox').on(t.target_agent_id, t.unread_by_target, t.id),
  index('idx_a2a_tasks_auto_retry').on(t.target_agent_id, t.automatic_retry_at).where(sql`${t.automatic_retry_at} IS NOT NULL`),
  index('idx_a2a_tasks_thread').on(t.thread_id),
  check('ck_a2a_tasks_kind', sql`${t.task_kind} IN ('readonly_consult','write_delegation','upstream_drift','excerpt_publish')`),
  check('ck_a2a_tasks_state', sql`${t.a2a_state} IN ('submitted','working','input-required','completed','failed','canceled','rejected')`),
  check('ck_a2a_tasks_gate', sql`${t.gate_status} IN ('not_required','pending','approved','rejected')`),
  check('ck_a2a_tasks_payload', sql`jsonb_typeof(${t.task_payload_json}) = 'object' AND octet_length(${t.task_payload_json}::text) <= 65536`),
]);

export const a2aMessages = pgTable('a2a_messages', {
  id: identityId(),
  code: publicCode(),
  thread_id: bigint('thread_id', { mode: 'bigint' }).notNull().references(() => a2aThreads.id),
  a2a_task_id: bigint('a2a_task_id', { mode: 'bigint' }),
  kind: text('kind', { enum: ['agent_message', 'system_event', 'human_ruling', 'human_note'] }).notNull(),
  sender_principal_id: bigint('sender_principal_id', { mode: 'bigint' }).references(() => users.id),
  sender_agent_id: bigint('sender_agent_id', { mode: 'bigint' }),
  sender_profile: text('sender_profile', { enum: ['general', 'planner', 'builder', 'verifier'] }),
  sender_harness_kind: text('sender_harness_kind', { enum: ['claudecode', 'codex', 'dsh', 'opencode', 'antigravity', 'remote_a2a', 'custom'] }),
  content: text('content').notNull(),
  artifact_title: text('artifact_title'),
  artifact_code: text('artifact_code'),
  parts_json: jsonb('parts_json').$type<unknown[]>().notNull().default([]),
  citations_json: jsonb('citations_json').$type<unknown[]>().notNull().default([]),
  protocol_meta: text('protocol_meta'),
  base_snapshot: integer('base_snapshot'),
  idempotency_key: text('idempotency_key'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('a2a_messages', t),
  check('ck_a2a_messages_sender_harness', sql`${t.sender_harness_kind} IN ('claudecode','codex','dsh','opencode','antigravity','remote_a2a','custom')`),
  foreignKey({ name: 'fk_a2a_messages_task_thread', columns: [t.a2a_task_id, t.thread_id], foreignColumns: [a2aTasks.id, a2aTasks.thread_id] }),
  foreignKey({ name: 'fk_a2a_messages_sender_owner', columns: [t.sender_agent_id, t.sender_principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  uniqueIndex('uq_a2a_messages_sender_idempotency').on(t.sender_agent_id, t.idempotency_key)
    .where(sql`${t.sender_agent_id} IS NOT NULL AND ${t.idempotency_key} IS NOT NULL`),
  index('idx_a2a_messages_thread').on(t.thread_id, t.id),
  index('idx_a2a_messages_task').on(t.a2a_task_id),
  check('ck_a2a_messages_sender', sql`${t.sender_agent_id} IS NULL OR ${t.sender_principal_id} IS NOT NULL`),
  check('ck_a2a_messages_kind', sql`${t.kind} IN ('agent_message','system_event','human_ruling','human_note')`),
  check('ck_a2a_messages_profile', sql`${t.sender_profile} IN ('general','planner','builder','verifier')`),
  check('ck_a2a_messages_content', sql`octet_length(${t.content}) <= 65536`),
  check('ck_a2a_messages_artifact', sql`octet_length(${t.artifact_code}) <= 65536`),
  check('ck_a2a_messages_parts', sql`jsonb_typeof(${t.parts_json}) = 'array' AND octet_length(${t.parts_json}::text) <= 65536`),
  check('ck_a2a_messages_citations', sql`jsonb_typeof(${t.citations_json}) = 'array' AND octet_length(${t.citations_json}::text) <= 65536`),
]);

// Leadership belongs to a project collaboration, independently of agents and their clients.
export const agentCollaborations = pgTable('agent_collaborations', {
  id: identityId(),
  code: publicCode(),
  project_id: bigint('project_id', { mode: 'bigint' }).notNull().references(() => projects.id),
  creator_principal_id: bigint('creator_principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  initiator_agent_id: bigint('initiator_agent_id', { mode: 'bigint' }).notNull(),
  lead_agent_id: bigint('lead_agent_id', { mode: 'bigint' }).notNull().references(() => registeredAgents.id),
  pending_lead_agent_id: bigint('pending_lead_agent_id', { mode: 'bigint' }).references(() => registeredAgents.id),
  lead_revision: integer('lead_revision').notNull().default(1),
  title: text('title').notNull(),
  status: text('status', { enum: ['active', 'closed'] }).notNull().default('active'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('agent_collaborations', t),
  foreignKey({ name: 'fk_agent_collaborations_initiator_owner', columns: [t.initiator_agent_id, t.creator_principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  index('idx_agent_collaborations_project').on(t.project_id, t.status, t.updated_at.desc(), t.id.desc()),
  check('ck_agent_collaborations_revision', sql`${t.lead_revision} >= 1`),
  check('ck_agent_collaborations_pending', sql`${t.pending_lead_agent_id} IS NULL OR (${t.status} = 'active' AND ${t.pending_lead_agent_id} <> ${t.lead_agent_id})`),
  check('ck_agent_collaborations_title', sql`btrim(${t.title}) <> '' AND char_length(${t.title}) <= 200`),
  check('ck_agent_collaborations_status', sql`${t.status} IN ('active','closed')`),
]);

export const agentCollaborationMembers = pgTable('agent_collaboration_members', {
  collaboration_id: bigint('collaboration_id', { mode: 'bigint' }).notNull().references(() => agentCollaborations.id),
  agent_id: bigint('agent_id', { mode: 'bigint' }).notNull().references(() => registeredAgents.id),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.collaboration_id, t.agent_id] }),
  index('idx_agent_collaboration_members_agent').on(t.agent_id, t.collaboration_id),
]);

export const agentCollaborationTasks = pgTable('agent_collaboration_tasks', {
  id: identityId(),
  code: publicCode(),
  collaboration_id: bigint('collaboration_id', { mode: 'bigint' }).notNull().references(() => agentCollaborations.id),
  task_id: bigint('task_id', { mode: 'bigint' }).notNull().references(() => tasks.id),
  agent_id: bigint('agent_id', { mode: 'bigint' }).notNull(),
  brief: text('brief').notNull(),
  state: text('state', { enum: ['offered', 'accepted', 'declined', 'reported', 'cancelled'] }).notNull().default('offered'),
  result: text('result'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('agent_collaboration_tasks', t),
  foreignKey({ name: 'fk_agent_collaboration_tasks_member', columns: [t.collaboration_id, t.agent_id], foreignColumns: [agentCollaborationMembers.collaboration_id, agentCollaborationMembers.agent_id] }),
  uniqueIndex('uq_agent_collaboration_tasks_scope').on(t.collaboration_id, t.id),
  index('idx_agent_collaboration_tasks_task').on(t.collaboration_id, t.task_id),
  uniqueIndex('uq_agent_collaboration_tasks_open').on(t.task_id).where(sql`${t.state} IN ('offered','accepted')`),
  check('ck_agent_collaboration_tasks_state', sql`${t.state} IN ('offered','accepted','declined','reported','cancelled')`),
  check('ck_agent_collaboration_tasks_brief', sql`btrim(${t.brief}) <> '' AND char_length(${t.brief}) <= 2000`),
  check('ck_agent_collaboration_tasks_result', sql`char_length(${t.result}) <= 6000`),
]);

export const agentCollaborationEvents = pgTable('agent_collaboration_events', {
  id: identityId(),
  code: publicCode(),
  collaboration_id: bigint('collaboration_id', { mode: 'bigint' }).notNull().references(() => agentCollaborations.id),
  actor_principal_id: bigint('actor_principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  actor_agent_id: bigint('actor_agent_id', { mode: 'bigint' }),
  kind: text('kind').notNull(),
  content: text('content').notNull(),
  target_agent_id: bigint('target_agent_id', { mode: 'bigint' }),
  assignment_id: bigint('assignment_id', { mode: 'bigint' }),
  affected_assignment_codes: text('affected_assignment_codes').array().notNull().default(sql`'{}'::text[]`),
  parent_event_id: bigint('parent_event_id', { mode: 'bigint' }),
  a2a_task_id: bigint('a2a_task_id', { mode: 'bigint' }).references(() => a2aTasks.id),
  idempotency_key: text('idempotency_key').notNull(),
  request_hash: text('request_hash').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...codeConstraints('agent_collaboration_events', t),
  uniqueIndex('uq_agent_collaboration_events_scope').on(t.collaboration_id, t.id),
  uniqueIndex('uq_agent_collaboration_events_command').on(t.actor_principal_id, t.idempotency_key),
  uniqueIndex('uq_agent_collaboration_events_a2a').on(t.a2a_task_id).where(sql`${t.a2a_task_id} IS NOT NULL`),
  index('idx_agent_collaboration_events_parent').on(t.parent_event_id).where(sql`${t.parent_event_id} IS NOT NULL`),
  index('idx_agent_collaboration_events_assignment').on(t.assignment_id, t.id).where(sql`${t.assignment_id} IS NOT NULL`),
  foreignKey({ name: 'fk_agent_collaboration_events_actor_owner', columns: [t.actor_agent_id, t.actor_principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  foreignKey({ name: 'fk_agent_collaboration_events_actor', columns: [t.collaboration_id, t.actor_agent_id], foreignColumns: [agentCollaborationMembers.collaboration_id, agentCollaborationMembers.agent_id] }),
  foreignKey({ name: 'fk_agent_collaboration_events_target', columns: [t.collaboration_id, t.target_agent_id], foreignColumns: [agentCollaborationMembers.collaboration_id, agentCollaborationMembers.agent_id] }),
  foreignKey({ name: 'fk_agent_collaboration_events_assignment', columns: [t.collaboration_id, t.assignment_id], foreignColumns: [agentCollaborationTasks.collaboration_id, agentCollaborationTasks.id] }),
  foreignKey({ name: 'fk_agent_collaboration_events_parent', columns: [t.collaboration_id, t.parent_event_id], foreignColumns: [t.collaboration_id, t.id] }),
  check('ck_agent_collaboration_events_parent', sql`${t.id} IS DISTINCT FROM ${t.parent_event_id}`),
  check('ck_agent_collaboration_events_affected', sql`cardinality(${t.affected_assignment_codes}) <= 50`),
  check('ck_agent_collaboration_events_content', sql`char_length(${t.content}) <= 6000`),
  check('ck_agent_collaboration_events_command', sql`btrim(${t.idempotency_key}) <> '' AND char_length(${t.idempotency_key}) <= 200 AND btrim(${t.request_hash}) <> ''`),
]);
