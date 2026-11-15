-- Additive derived job data only. No canonical memories, chats or configuration values rewritten.
ALTER TABLE memory_reviewer_run_v1 ADD COLUMN source_snapshot jsonb, ADD COLUMN query_result jsonb, ADD COLUMN reviewer_budget jsonb, ADD COLUMN owner_token text, ADD COLUMN heartbeat_at timestamptz, ADD COLUMN execution_mode text NOT NULL DEFAULT 'shadow';
--> statement-breakpoint
CREATE TABLE memory_reviewer_batch_v1 (
 generation_id text NOT NULL REFERENCES memory_reviewer_run_v1(generation_id) ON DELETE CASCADE,
 batch_no integer NOT NULL, input_hash text NOT NULL,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','completed','uncertain','failed')),
 selected_ids jsonb NOT NULL DEFAULT '[]', metrics jsonb NOT NULL DEFAULT '{}',
 outbound_started_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(generation_id,batch_no)
);
--> statement-breakpoint
-- Small private projections, never mounted as static resources. Body remains in canonical memory tables.
CREATE TABLE memory_reviewer_candidate_v1 (
 generation_id text NOT NULL REFERENCES memory_reviewer_run_v1(generation_id) ON DELETE CASCADE,
 source_id text NOT NULL, kind text NOT NULL CHECK(kind IN ('managed_memory','social_person','social_event')),
 metadata jsonb NOT NULL, PRIMARY KEY(generation_id,source_id)
);

--> statement-breakpoint
CREATE TABLE memory_recall_embedding_v3 (
 agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
 source_id text NOT NULL, kind text NOT NULL,
 version integer NOT NULL, append_epoch integer NOT NULL, content_hash text NOT NULL,
 fingerprint text NOT NULL, embedding jsonb,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','ready','stale','failed','uncertain')),
 outbound_started_at timestamptz, owner_token text, worker_owner text, error_code text,
 updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(agent_id,source_id)
);

--> statement-breakpoint
-- Inherit only the existing application's complete reviewer DML role, never PUBLIC or read-only roles.
DO $$ DECLARE role_name text; BEGIN
 FOR role_name IN SELECT rolname FROM pg_roles WHERE NOT rolsuper
  AND has_table_privilege(oid,'public.memory_reviewer_run_v1','SELECT')
  AND has_table_privilege(oid,'public.memory_reviewer_run_v1','INSERT')
  AND has_table_privilege(oid,'public.memory_reviewer_run_v1','UPDATE')
  AND has_table_privilege(oid,'public.memory_reviewer_run_v1','DELETE')
 LOOP EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.memory_reviewer_batch_v1,public.memory_reviewer_candidate_v1,public.memory_recall_embedding_v3 TO %I',role_name); END LOOP;
END $$;

--> statement-breakpoint
CREATE INDEX memory_recall_embedding_state_v3 ON memory_recall_embedding_v3(state);
--> statement-breakpoint
CREATE FUNCTION memory_recall_invalidate_v3() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_id text; target_agent text; BEGIN
 IF TG_TABLE_NAME='memory_append_v03' THEN target_id:=COALESCE(NEW.memory_id,OLD.memory_id);SELECT agent_id INTO target_agent FROM managed_memory WHERE id=target_id;
 ELSE target_id:=COALESCE(NEW.id,OLD.id);target_agent:=COALESCE(NEW.agent_id,OLD.agent_id); END IF;
 UPDATE memory_recall_embedding_v3 SET state='stale',updated_at=now() WHERE memory_recall_embedding_v3.agent_id=target_agent AND memory_recall_embedding_v3.source_id=target_id AND state<>'stale';
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER memory_recall_managed_v3 AFTER INSERT OR UPDATE OR DELETE ON managed_memory FOR EACH ROW EXECUTE FUNCTION memory_recall_invalidate_v3();
--> statement-breakpoint
CREATE TRIGGER memory_recall_append_v3 AFTER INSERT OR UPDATE OR DELETE ON memory_append_v03 FOR EACH ROW EXECUTE FUNCTION memory_recall_invalidate_v3();
--> statement-breakpoint
CREATE TRIGGER memory_recall_person_v3 AFTER INSERT OR UPDATE OR DELETE ON social_person_v03 FOR EACH ROW EXECUTE FUNCTION memory_recall_invalidate_v3();
--> statement-breakpoint
CREATE TRIGGER memory_recall_event_v3 AFTER INSERT OR UPDATE OR DELETE ON social_event_v03 FOR EACH ROW EXECUTE FUNCTION memory_recall_invalidate_v3();
