-- The owner's private working style is separate from the shared AgentCard.
ALTER TABLE registered_agents
  ADD COLUMN persona text NOT NULL DEFAULT '',
  ADD COLUMN agreements_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN identity_revision integer NOT NULL DEFAULT 1,
  ADD COLUMN sleep_model_enabled boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT ck_registered_agents_persona CHECK (char_length(persona) <= 1800 AND identity_revision >= 1),
  ADD CONSTRAINT ck_registered_agents_agreements CHECK (
    jsonb_typeof(agreements_json) = 'array' AND jsonb_array_length(agreements_json) <= 12
    AND octet_length(agreements_json::text) <= 16384
  );
--> statement-breakpoint
-- Keep gateway settings separate from public URLs and their optimistic revision.
ALTER TABLE system_settings
  ADD COLUMN memory_model_json jsonb,
  ADD COLUMN memory_model_revision integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT ck_system_settings_model CHECK (
    memory_model_revision >= 0 AND (memory_model_json IS NULL OR jsonb_typeof(memory_model_json) = 'object')
  );
