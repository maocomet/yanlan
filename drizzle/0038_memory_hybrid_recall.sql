-- Opt-in only. Existing off/shadow settings and immutable generations are unchanged.
ALTER TABLE memory_retrieval_config_v2 DROP CONSTRAINT memory_retrieval_config_v2_mode_check;
ALTER TABLE memory_retrieval_config_v2 ADD CONSTRAINT memory_retrieval_config_v2_mode_check CHECK(mode IN ('off','shadow','active'));
--> statement-breakpoint
-- Preserve the invoker permission boundary and staged activation established by 0037.
CREATE OR REPLACE FUNCTION memory_vector_invalidate_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a text; m text;
BEGIN
 IF TG_TABLE_NAME='managed_memory' THEN a:=NEW.agent_id; m:=NEW.id;
 ELSE
  SELECT agent_id INTO a FROM managed_memory WHERE id=COALESCE(NEW.memory_id,OLD.memory_id);
  m:=COALESCE(NEW.memory_id,OLD.memory_id);
 END IF;
 UPDATE memory_embedding_index_v2 SET state='stale' WHERE agent_id=a AND memory_id=m;
 IF EXISTS(SELECT 1 FROM memory_retrieval_config_v2 WHERE agent_id=a AND mode IN ('shadow','active') AND consents->'index'->>'allowed'='true') AND EXISTS(SELECT 1 FROM managed_memory WHERE id=m AND agent_id=a AND deleted_at IS NULL AND read_policy='RECALL' AND fixed_slot IS NULL AND NOT(section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)) THEN
  INSERT INTO memory_embedding_job_v2(agent_id,memory_id) VALUES(a,m)
  ON CONFLICT(agent_id,memory_id) DO UPDATE SET revision=memory_embedding_job_v2.revision+1,status='queued',attempts=0,lease_token=NULL,lease_until=NULL,outbound_started_at=NULL,error_code=NULL,updated_at=now();
 ELSE
  UPDATE memory_embedding_job_v2 SET status='cancelled',revision=revision+1,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE agent_id=a AND memory_id=m AND status IN ('queued','running');
 END IF;
 RETURN NULL;
END $$;
