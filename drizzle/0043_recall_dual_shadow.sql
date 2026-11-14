-- A legacy OFF mode also suspended outbound work. Preserve consent bytes, require an explicit new save before independent Embedding work.
ALTER TABLE memory_retrieval_config_v2 ADD COLUMN embedding_enabled boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Metadata only, inherits authenticated reviewer run ownership and seven-day expiry.
ALTER TABLE memory_reviewer_run_v1 ADD COLUMN private_evidence jsonb NOT NULL DEFAULT '{}', ADD COLUMN query_started_at timestamptz;
--> statement-breakpoint
-- Preserve original settings for audit/rollback; never restore active mode automatically.
CREATE TABLE memory_recall_legacy_settings_v1 (
 agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE CASCADE,
 retrieval jsonb, reviewer jsonb, retired_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO memory_recall_legacy_settings_v1(agent_id,retrieval,reviewer)
 SELECT a.id,to_jsonb(r),to_jsonb(c) FROM ai_actor a
 LEFT JOIN memory_retrieval_config_v2 r ON r.agent_id=a.id
 LEFT JOIN memory_reviewer_config_v1 c ON c.agent_id=a.id
 WHERE r.agent_id IS NOT NULL OR c.agent_id IS NOT NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE memory_retrieval_config_v2 SET mode='off',version=version+1,updated_at=now() WHERE mode<>'off';
--> statement-breakpoint
-- New outbound protocol requires explicit re-enablement. Existing embedding consents/indexes are untouched.
UPDATE memory_reviewer_config_v1 SET mode='off',consent=false,version=version+1,updated_at=now() WHERE mode<>'off' OR consent;
--> statement-breakpoint
UPDATE memory_shadow_run_v2 SET status='skipped',lease_token=NULL,metrics='{"reason":"legacy_mode_retired"}' WHERE status IN ('queued','running');
--> statement-breakpoint
UPDATE memory_reviewer_run_v1 SET status='skipped',lease_token=NULL,metrics='{"reason":"protocol_changed","context_modified":false}' WHERE status IN ('queued','running');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION memory_vector_invalidate_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a text; m text;
BEGIN
 IF TG_TABLE_NAME='managed_memory' THEN a:=NEW.agent_id; m:=NEW.id;
 ELSE
  SELECT agent_id INTO a FROM managed_memory WHERE id=COALESCE(NEW.memory_id,OLD.memory_id);
  m:=COALESCE(NEW.memory_id,OLD.memory_id);
 END IF;
 UPDATE memory_embedding_index_v2 SET state='stale' WHERE agent_id=a AND memory_id=m;
 IF EXISTS(SELECT 1 FROM memory_retrieval_config_v2 WHERE agent_id=a AND embedding_enabled AND consents->'index'->>'allowed'='true') AND EXISTS(SELECT 1 FROM managed_memory WHERE id=m AND agent_id=a AND deleted_at IS NULL AND lifecycle_state='active' AND read_policy='RECALL' AND fixed_slot IS NULL AND NOT(section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)) THEN
  INSERT INTO memory_embedding_job_v2(agent_id,memory_id) VALUES(a,m)
  ON CONFLICT(agent_id,memory_id) DO UPDATE SET revision=memory_embedding_job_v2.revision+1,status='queued',attempts=0,lease_token=NULL,lease_until=NULL,outbound_started_at=NULL,error_code=NULL,updated_at=now();
 ELSE
  UPDATE memory_embedding_job_v2 SET status='cancelled',revision=revision+1,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE agent_id=a AND memory_id=m AND status IN ('queued','running');
 END IF;
 RETURN NULL;
END $$;
