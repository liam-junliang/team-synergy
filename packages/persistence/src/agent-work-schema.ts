import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core';
import type { WorkCheckpoint, WorkEvent, WorkEventKind } from '@team-synergy/contracts';
import { projects, registeredAgents, users } from './schema.js';

const identity = () => ({
  id: bigint('id', { mode: 'bigint' }).primaryKey().generatedByDefaultAsIdentity(),
  code: varchar('code', { length: 20 }).notNull().default(sql`acp_generate_public_code()`),
});

export const agentWorkThreads = pgTable('agent_work_threads', {
  ...identity(),
  agent_id: bigint('agent_id', { mode: 'bigint' }).notNull(),
  principal_id: bigint('principal_id', { mode: 'bigint' }).notNull().references(() => users.id),
  project_id: bigint('project_id', { mode: 'bigint' }).references(() => projects.id),
  key_hash: text('key_hash').notNull(),
  thread_key: text('thread_key'),
  title: text('title').notNull(),
  status: text('status', { enum: ['active', 'paused', 'done'] }).notNull().default('active'),
  event_count: integer('event_count').notNull().default(0),
  checkpoint_count: integer('checkpoint_count').notNull().default(0),
  last_event_at: timestamp('last_event_at', { withTimezone: true }).notNull(),
  last_received_at: timestamp('last_received_at', { withTimezone: true }).notNull().defaultNow(),
  sleep_token: text('sleep_token'),
  lease_until: timestamp('lease_until', { withTimezone: true }),
}, t => [
  foreignKey({ name: 'fk_agent_work_threads_owner', columns: [t.agent_id, t.principal_id], foreignColumns: [registeredAgents.id, registeredAgents.principal_id] }),
  uniqueIndex('uq_agent_work_threads_code').on(t.code),
  uniqueIndex('uq_agent_work_threads_key').on(t.agent_id, sql`coalesce(${t.project_id},0)`, t.key_hash),
  index('idx_agent_work_threads_recent').on(t.agent_id, t.last_event_at.desc()).where(sql`${t.thread_key} IS NOT NULL`),
  index('idx_agent_work_threads_idle').on(t.last_received_at).where(sql`${t.event_count} > ${t.checkpoint_count}`),
  check('ck_agent_work_threads_code', sql`${t.code} ~ '^[0-9A-HJKMNP-TV-Z]{20}$'`),
  check('ck_agent_work_threads_hash', sql`${t.key_hash} ~ '^[0-9a-f]{64}$'`),
  check('ck_agent_work_threads_status', sql`${t.status} IN ('active','paused','done')`),
  check('ck_agent_work_threads_progress', sql`${t.checkpoint_count} BETWEEN 0 AND ${t.event_count}`),
  check('ck_agent_work_threads_identity', sql`
    (${t.thread_key} IS NULL AND ${t.title} = '' AND ${t.event_count} = 0 AND ${t.sleep_token} IS NULL)
    OR (${t.thread_key} IS NOT NULL AND char_length(${t.thread_key}) BETWEEN 1 AND 160 AND char_length(${t.title}) BETWEEN 1 AND 120)
  `),
]);

export const agentWorkEvents = pgTable('agent_work_events', {
  ...identity(),
  thread_id: bigint('thread_id', { mode: 'bigint' }).notNull().references(() => agentWorkThreads.id, { onDelete: 'cascade' }),
  sequence: integer('sequence').notNull(),
  event_key: text('event_key').notNull(),
  payload_hash: text('payload_hash').notNull(),
  occurred_at: timestamp('occurred_at', { withTimezone: true }).notNull(),
  kind: text('kind').$type<WorkEventKind>().notNull(),
  host: text('host').notNull(),
  summary: text('summary').notNull(),
  details_json: jsonb('details_json').$type<Pick<WorkEvent, 'completed' | 'pending' | 'artifacts' | 'next_step' | 'activity_only'>>().notNull(),
  project_snapshot: integer('project_snapshot'),
}, t => [
  uniqueIndex('uq_agent_work_events_code').on(t.code),
  uniqueIndex('uq_agent_work_events_key').on(t.thread_id, t.event_key),
  uniqueIndex('uq_agent_work_events_seq').on(t.thread_id, t.sequence),
  index('idx_agent_work_events_time').on(t.thread_id, t.occurred_at.desc(), t.sequence.desc()),
  check('ck_agent_work_events_code', sql`${t.code} ~ '^[0-9A-HJKMNP-TV-Z]{20}$'`),
  check('ck_agent_work_events_hash', sql`${t.payload_hash} ~ '^[0-9a-f]{64}$'`),
  check('ck_agent_work_events_kind', sql`${t.kind} IN ('note','progress','checkpoint','decision','failure','result','pause','complete','reopen')`),
  check('ck_agent_work_events_payload', sql`${t.sequence} > 0 AND char_length(${t.event_key}) BETWEEN 1 AND 160 AND char_length(${t.host}) BETWEEN 1 AND 64
    AND char_length(${t.summary}) BETWEEN 1 AND 1200 AND jsonb_typeof(${t.details_json}) = 'object' AND octet_length(${t.details_json}::text) <= 65536`),
]);

export const agentWorkCheckpoints = pgTable('agent_work_checkpoints', {
  ...identity(),
  thread_id: bigint('thread_id', { mode: 'bigint' }).notNull().references(() => agentWorkThreads.id, { onDelete: 'cascade' }),
  event_count: integer('event_count').notNull(),
  project_snapshot: integer('project_snapshot'),
  checkpoint_json: jsonb('checkpoint_json').$type<Omit<WorkCheckpoint, 'created_at' | 'event_count'>>().notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('uq_agent_work_checkpoints_code').on(t.code),
  uniqueIndex('uq_agent_work_checkpoints_version').on(t.thread_id, t.event_count),
  check('ck_agent_work_checkpoints_code', sql`${t.code} ~ '^[0-9A-HJKMNP-TV-Z]{20}$'`),
  check('ck_agent_work_checkpoints_payload', sql`${t.event_count} > 0 AND jsonb_typeof(${t.checkpoint_json}) = 'object' AND octet_length(${t.checkpoint_json}::text) <= 65536`),
]);
