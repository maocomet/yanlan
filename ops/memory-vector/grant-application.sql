-- psql -v app_role=APP_ROLE -f ... ; isolated rehearsal first, explicit production approval required.
\set ON_ERROR_STOP on
\if :{?app_role}
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
-- Block old writers only for this short local transaction; never across HTTP.
LOCK TABLE managed_memory,memory_append_v03 IN SHARE ROW EXCLUSIVE MODE;
GRANT SELECT,INSERT,UPDATE,DELETE ON memory_function_model_v2,memory_retrieval_config_v2,
 memory_embedding_index_v2,memory_embedding_job_v2,memory_embedding_usage_v2,memory_shadow_run_v2 TO :"app_role";
-- Invalidate derived rows before enabling, including writes made while triggers were inert.
DO $$ BEGIN
IF EXISTS(SELECT 1 FROM pg_trigger WHERE tgname IN ('memory_vector_memory_v2','memory_vector_append_v2') AND tgrelid IN ('managed_memory'::regclass,'memory_append_v03'::regclass) AND tgenabled<>'O') THEN
UPDATE memory_embedding_index_v2 SET state='stale';
INSERT INTO memory_embedding_job_v2(agent_id,memory_id)
 SELECT m.agent_id,m.id FROM managed_memory m JOIN memory_retrieval_config_v2 c ON c.agent_id=m.agent_id
 WHERE m.deleted_at IS NULL AND m.lifecycle_state='active' AND m.read_policy='RECALL' AND m.fixed_slot IS NULL AND NOT(m.section='INTIMACY' AND m.keywords @> '["__yanlan_intimacy_preferences"]'::jsonb) AND c.mode IN ('shadow','active') AND c.consents->'index'->>'allowed'='true'
 ON CONFLICT(agent_id,memory_id) DO UPDATE SET revision=memory_embedding_job_v2.revision+1,status='queued',lease_token=NULL,lease_until=NULL,outbound_started_at=NULL,error_code=NULL,updated_at=now();
END IF;
END $$;
ALTER TABLE managed_memory ENABLE TRIGGER memory_vector_memory_v2;
ALTER TABLE memory_append_v03 ENABLE TRIGGER memory_vector_append_v2;
COMMIT;
-- After optional provision.sql succeeds, separately grant its table to this same role:
-- GRANT SELECT,INSERT,UPDATE,DELETE ON public.memory_embedding_value_v2 TO :"app_role";
\else
\echo 'app_role is required; no privileges changed'
\quit 1
\endif
