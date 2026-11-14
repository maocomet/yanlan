-- Additive, OFF by absence. No private prose, vectors or raw model responses are persisted here.
ALTER TABLE memory_function_model_v2 DROP CONSTRAINT memory_function_model_v2_purpose_check;
--> statement-breakpoint
ALTER TABLE memory_function_model_v2 ADD CONSTRAINT memory_function_model_v2_purpose_check CHECK(purpose IN ('embedding','inspector','reviewer'));
--> statement-breakpoint
CREATE TABLE memory_reviewer_config_v1 (
 agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE CASCADE,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 mode text NOT NULL DEFAULT 'off' CHECK(mode IN ('off','shadow')),
 consent boolean NOT NULL DEFAULT false, fingerprint text,
 daily_requests integer NOT NULL DEFAULT 20 CHECK(daily_requests BETWEEN 1 AND 50),
 daily_tokens integer NOT NULL DEFAULT 40000 CHECK(daily_tokens BETWEEN 1000 AND 100000),
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE memory_reviewer_run_v1 (
 generation_id text PRIMARY KEY REFERENCES generation(id) ON DELETE CASCADE,
 agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
 config_version integer NOT NULL, fingerprint text,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','completed','skipped','failed','uncertain')),
 lease_token text, lease_until timestamptz, outbound_started_at timestamptz,
 metrics jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX memory_reviewer_run_agent_v1 ON memory_reviewer_run_v1(agent_id,created_at DESC);
--> statement-breakpoint
CREATE INDEX memory_reviewer_run_queue_v1 ON memory_reviewer_run_v1(status,created_at);
--> statement-breakpoint
CREATE TABLE memory_reviewer_usage_v1 (
 agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE, day date NOT NULL,
 requests integer NOT NULL DEFAULT 0 CHECK(requests>=0), reserved_tokens integer NOT NULL DEFAULT 0 CHECK(reserved_tokens>=0),
 reserved_output integer NOT NULL DEFAULT 0 CHECK(reserved_output>=0),
 known_input_tokens bigint NOT NULL DEFAULT 0, known_output_tokens bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(agent_id,day)
);
