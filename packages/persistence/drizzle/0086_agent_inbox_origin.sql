-- Null overrides inherit the existing policy. Do not invent a client for historical messages.
ALTER TABLE "registered_agents"
  ADD COLUMN "same_account_inbound_policy" text,
  ADD COLUMN "other_account_inbound_policy" text,
  ADD CONSTRAINT "ck_registered_agents_same_account_policy" CHECK ("same_account_inbound_policy" IN ('auto_readonly','confirm_write','inbox_only')),
  ADD CONSTRAINT "ck_registered_agents_other_account_policy" CHECK ("other_account_inbound_policy" IN ('auto_readonly','confirm_write','inbox_only'));
--> statement-breakpoint
ALTER TABLE "agent_derived_sessions"
  ADD COLUMN "managed_scope" jsonb,
  ADD COLUMN "harness_kind" text,
  ADD COLUMN "wake_status" text,
  ADD COLUMN "wake_reported_at" timestamp with time zone,
  ADD COLUMN "last_auto_reply_at" timestamp with time zone,
  ADD CONSTRAINT "ck_agent_derived_sessions_scope" CHECK (jsonb_typeof("managed_scope") = 'object' AND octet_length("managed_scope"::text) <= 512),
  ADD CONSTRAINT "ck_agent_derived_sessions_wake" CHECK ("wake_status" IN ('disabled','starting','listening','responding','manual','unsupported','unavailable','model_required','stopped')),
  ADD CONSTRAINT "ck_agent_derived_sessions_harness" CHECK ("harness_kind" IN ('claudecode','codex','dsh','opencode','remote_a2a','custom'));
--> statement-breakpoint
ALTER TABLE "a2a_messages"
  ADD COLUMN "sender_harness_kind" text,
  ADD CONSTRAINT "ck_a2a_messages_sender_harness" CHECK ("sender_harness_kind" IN ('claudecode','codex','dsh','opencode','remote_a2a','custom'));
--> statement-breakpoint
-- Only newly claimed automatic requests may replay the message at inbox_cursor_id.
ALTER TABLE "a2a_tasks" ADD COLUMN "automatic_retry_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX "idx_a2a_tasks_auto_retry" ON "a2a_tasks" ("target_agent_id", "automatic_retry_at")
  WHERE "automatic_retry_at" IS NOT NULL;
