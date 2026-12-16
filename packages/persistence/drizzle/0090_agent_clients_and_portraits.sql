-- Preserve all existing portraits and recorded message origins.
ALTER TABLE registered_agents
  DROP CONSTRAINT ck_registered_agents_portrait,
  ADD CONSTRAINT ck_registered_agents_portrait CHECK (portrait BETWEEN 0 AND 7),
  DROP CONSTRAINT ck_registered_agents_harness,
  ADD CONSTRAINT ck_registered_agents_harness CHECK (harness_kind IN ('claudecode','codex','dsh','opencode','antigravity','remote_a2a','custom'));
--> statement-breakpoint
ALTER TABLE agent_identity_history
  DROP CONSTRAINT ck_agent_identity_history_profile,
  ADD CONSTRAINT ck_agent_identity_history_profile CHECK (
    revision > 0 AND char_length(btrim(display_name)) BETWEEN 1 AND 80
    AND char_length(persona) <= 1800 AND portrait BETWEEN 0 AND 7
  );
--> statement-breakpoint
ALTER TABLE agent_executors
  DROP CONSTRAINT ck_agent_executors_harness,
  ADD CONSTRAINT ck_agent_executors_harness CHECK (harness_kind IN ('codex','claudecode','opencode','dsh','antigravity'));
--> statement-breakpoint
ALTER TABLE agent_derived_sessions
  DROP CONSTRAINT ck_agent_derived_sessions_harness,
  ADD CONSTRAINT ck_agent_derived_sessions_harness CHECK (harness_kind IN ('claudecode','codex','dsh','opencode','antigravity','remote_a2a','custom'));
--> statement-breakpoint
ALTER TABLE a2a_messages
  DROP CONSTRAINT ck_a2a_messages_sender_harness,
  ADD CONSTRAINT ck_a2a_messages_sender_harness CHECK (sender_harness_kind IN ('claudecode','codex','dsh','opencode','antigravity','remote_a2a','custom'));
--> statement-breakpoint
ALTER TABLE agent_plugin_targets
  DROP CONSTRAINT ck_agent_plugin_targets_host,
  ADD CONSTRAINT ck_agent_plugin_targets_host CHECK (host IN ('codex','dsh','claudecode','antigravity'));
