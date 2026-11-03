-- Additive only: old documents, append epochs, revisions and frozen Generations are untouched.
ALTER TABLE managed_memory ADD COLUMN lifecycle_state text NOT NULL DEFAULT 'active'
 CHECK(lifecycle_state IN ('active','superseded'));
ALTER TABLE managed_memory ADD CONSTRAINT memory_important_lifecycle_check CHECK(
 lifecycle_state='active' OR (fixed_slot IS NULL AND NOT(section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)));
--> statement-breakpoint
CREATE TABLE memory_relation_v2(
 id text PRIMARY KEY,agent_id text NOT NULL,from_memory_id text NOT NULL,to_memory_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('same_topic','continues','revises','split_from')),
 version integer NOT NULL DEFAULT 1 CHECK(version>0),from_version integer NOT NULL CHECK(from_version>0),to_version integer NOT NULL CHECK(to_version>0),
 source text NOT NULL,reason text NOT NULL,group_id text,position integer CHECK(position BETWEEN 0 AND 10000),
 created_at timestamptz NOT NULL DEFAULT now(),removed_at timestamptz,
 FOREIGN KEY(from_memory_id,agent_id) REFERENCES managed_memory(id,agent_id) ON DELETE RESTRICT,
 FOREIGN KEY(to_memory_id,agent_id) REFERENCES managed_memory(id,agent_id) ON DELETE RESTRICT,
 CHECK(from_memory_id<>to_memory_id),CHECK(kind<>'same_topic' OR from_memory_id<to_memory_id)
);
CREATE UNIQUE INDEX memory_relation_live_uq ON memory_relation_v2(agent_id,from_memory_id,to_memory_id,kind) WHERE removed_at IS NULL;
CREATE INDEX memory_relation_agent_to_idx ON memory_relation_v2(agent_id,to_memory_id);
CREATE UNIQUE INDEX memory_relation_operation_uq ON memory_mutation_v03(agent_id,(before_state->>'operation_key')) WHERE action='relation_operation';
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
 IF EXISTS(SELECT 1 FROM memory_retrieval_config_v2 WHERE agent_id=a AND mode IN ('shadow','active') AND consents->'index'->>'allowed'='true') AND EXISTS(SELECT 1 FROM managed_memory WHERE id=m AND agent_id=a AND deleted_at IS NULL AND lifecycle_state='active' AND read_policy='RECALL' AND fixed_slot IS NULL AND NOT(section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)) THEN
  INSERT INTO memory_embedding_job_v2(agent_id,memory_id) VALUES(a,m)
  ON CONFLICT(agent_id,memory_id) DO UPDATE SET revision=memory_embedding_job_v2.revision+1,status='queued',attempts=0,lease_token=NULL,lease_until=NULL,outbound_started_at=NULL,error_code=NULL,updated_at=now();
 ELSE
  UPDATE memory_embedding_job_v2 SET status='cancelled',revision=revision+1,lease_token=NULL,lease_until=NULL,updated_at=now() WHERE agent_id=a AND memory_id=m AND status IN ('queued','running');
 END IF;
 RETURN NULL;
END $$;
