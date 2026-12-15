-- Extend the existing state check in one statement. Old listeners and rows keep their meanings.
ALTER TABLE agent_derived_sessions
  DROP CONSTRAINT ck_agent_derived_sessions_wake,
  ADD CONSTRAINT ck_agent_derived_sessions_wake CHECK (wake_status IN
    ('disabled','starting','listening','responding','manual','unsupported','unavailable','model_required','limit_reached','stopped'));
