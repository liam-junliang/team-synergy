-- Expand the collaboration label only. Existing jobs and their task roles stay intact.
ALTER TABLE registered_agents
  DROP CONSTRAINT ck_registered_agents_profile,
  ADD CONSTRAINT ck_registered_agents_profile CHECK (default_profile IN ('general','planner','builder','verifier')),
  ALTER COLUMN default_profile SET DEFAULT 'general';
--> statement-breakpoint
ALTER TABLE a2a_messages
  DROP CONSTRAINT ck_a2a_messages_profile,
  ADD CONSTRAINT ck_a2a_messages_profile CHECK (sender_profile IN ('general','planner','builder','verifier'));
