-- Existing accounts keep temporary wakes. Saving local transcripts requires explicit opt-in.
ALTER TABLE registered_agents
  ADD COLUMN wake_session_mode text NOT NULL DEFAULT 'ephemeral',
  ADD CONSTRAINT ck_registered_agents_wake_session CHECK (wake_session_mode IN ('ephemeral','client'));
