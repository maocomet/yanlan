-- Optional vector capability is provisioned separately. No extension/type privilege is needed here.
CREATE TABLE memory_function_model_v2 (
 purpose text PRIMARY KEY CHECK(purpose IN ('embedding','inspector')),
 selection jsonb, version integer NOT NULL DEFAULT 1 CHECK(version>0),
 verified_fingerprint text, verified_dimensions integer, verified_at timestamptz,
 verify_started_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE memory_retrieval_config_v2 (
 agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE CASCADE,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 mode text NOT NULL DEFAULT 'off' CHECK(mode IN ('off','shadow')),
 consents jsonb NOT NULL DEFAULT '{}',
 daily_tokens integer NOT NULL DEFAULT 100000 CHECK(daily_tokens BETWEEN 1000 AND 1000000),
 daily_requests integer NOT NULL DEFAULT 100 CHECK(daily_requests BETWEEN 1 AND 1000),
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE memory_embedding_index_v2 (
 agent_id text NOT NULL, memory_id text NOT NULL,
 memory_version integer NOT NULL, append_epoch integer NOT NULL,
 content_hash text NOT NULL, fingerprint text NOT NULL, dimensions integer NOT NULL CHECK(dimensions BETWEEN 1 AND 16000),
 state text NOT NULL CHECK(state IN ('ready','stale')), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(agent_id,memory_id),
 FOREIGN KEY(memory_id,agent_id) REFERENCES managed_memory(id,agent_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE memory_embedding_job_v2 (
 agent_id text NOT NULL, memory_id text NOT NULL,
 revision integer NOT NULL DEFAULT 1, status text NOT NULL DEFAULT 'queued'
 CHECK(status IN ('queued','running','completed','failed','cancelled','uncertain')),
 attempts integer NOT NULL DEFAULT 0, lease_token text, lease_until timestamptz,
 outbound_started_at timestamptz, error_code text,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(agent_id,memory_id),
 FOREIGN KEY(memory_id,agent_id) REFERENCES managed_memory(id,agent_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE memory_embedding_usage_v2 (
 agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE, day date NOT NULL,
 requests integer NOT NULL DEFAULT 0, reserved_tokens integer NOT NULL DEFAULT 0,
 actual_tokens bigint NOT NULL DEFAULT 0, inflight_token text, inflight_until timestamptz, PRIMARY KEY(agent_id,day)
);
--> statement-breakpoint
CREATE TABLE memory_shadow_run_v2 (
 generation_id text PRIMARY KEY REFERENCES generation(id) ON DELETE CASCADE,
 agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
 status text NOT NULL CHECK(status IN ('queued','running','completed','failed','skipped','uncertain')),
 lease_token text, lease_until timestamptz, outbound_started_at timestamptz,
 metrics jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX memory_embedding_job_pending_v2 ON memory_embedding_job_v2(status,created_at);
CREATE INDEX memory_shadow_pending_v2 ON memory_shadow_run_v2(status,created_at);
--> statement-breakpoint
-- Runs in the original mutation transaction, including writes by a compatible older application.
CREATE FUNCTION memory_vector_invalidate_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a text; m text;
BEGIN
 IF TG_TABLE_NAME='managed_memory' THEN a:=NEW.agent_id; m:=NEW.id;
 ELSE
   SELECT agent_id INTO a FROM managed_memory WHERE id=COALESCE(NEW.memory_id,OLD.memory_id);
   m:=COALESCE(NEW.memory_id,OLD.memory_id);
 END IF;
 UPDATE memory_embedding_index_v2 SET state='stale' WHERE agent_id=a AND memory_id=m;
 IF EXISTS(SELECT 1 FROM memory_retrieval_config_v2 WHERE agent_id=a AND mode='shadow' AND consents->'index'->>'allowed'='true') THEN
  INSERT INTO memory_embedding_job_v2(agent_id,memory_id) VALUES(a,m)
  ON CONFLICT(agent_id,memory_id) DO UPDATE SET revision=memory_embedding_job_v2.revision+1,status='queued',attempts=0,
   lease_token=NULL,lease_until=NULL,outbound_started_at=NULL,error_code=NULL,updated_at=now();
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER memory_vector_memory_v2 AFTER INSERT OR UPDATE ON managed_memory FOR EACH ROW EXECUTE FUNCTION memory_vector_invalidate_v2();
CREATE TRIGGER memory_vector_append_v2 AFTER INSERT OR UPDATE OR DELETE ON memory_append_v03 FOR EACH ROW EXECUTE FUNCTION memory_vector_invalidate_v2();

--> statement-breakpoint
-- Stage inert triggers. Activation and application grants MUST commit atomically.
ALTER TABLE managed_memory DISABLE TRIGGER memory_vector_memory_v2;
ALTER TABLE memory_append_v03 DISABLE TRIGGER memory_vector_append_v2;
