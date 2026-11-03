ALTER TABLE provider_connection DROP CONSTRAINT provider_connection_provider_check;
ALTER TABLE provider_connection ADD CONSTRAINT provider_connection_provider_check CHECK (provider IN ('openrouter','glm','deepseek','openai-compatible','elevenlabs','fish-audio'));
--> statement-breakpoint
CREATE TABLE agent_voice_v1 (
 agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE CASCADE,
 connection_id text REFERENCES provider_connection(id), voice_id text NOT NULL DEFAULT '',
 version integer NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE voice_message_v1 (
 message_id text PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
 generation_id text NOT NULL REFERENCES generation(id), raw_text text NOT NULL DEFAULT '',
 plain_text text NOT NULL DEFAULT '', segments jsonb NOT NULL DEFAULT '[]', config jsonb,
 final boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE voice_job_v1 (
 id text PRIMARY KEY, message_id text NOT NULL REFERENCES voice_message_v1(message_id) ON DELETE CASCADE,
 segment_index integer NOT NULL, source_text text NOT NULL, config jsonb NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','ready','failed')),
 error_code text, duration_ms integer, size_bytes integer, claimed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE INDEX voice_job_pending_idx ON voice_job_v1(status,created_at);
--> statement-breakpoint
CREATE TABLE voice_preferences_v1 (
 owner_id text PRIMARY KEY REFERENCES user_account(id) ON DELETE CASCADE,
 selection jsonb, version integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
DO $$DECLARE app_role text; BEGIN
 FOR app_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('yanlan-v03','yanlan_app') LOOP
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON agent_voice_v1,voice_message_v1,voice_job_v1,voice_preferences_v1 TO %I',app_role);
 END LOOP;
END $$;
