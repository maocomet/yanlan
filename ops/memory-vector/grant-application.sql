-- psql -v app_role=APP_ROLE -f ... ; isolated rehearsal first, explicit production approval required.
\if :{?app_role}
BEGIN;
GRANT SELECT,INSERT,UPDATE,DELETE ON memory_function_model_v2,memory_retrieval_config_v2,
 memory_embedding_index_v2,memory_embedding_job_v2,memory_embedding_usage_v2,memory_shadow_run_v2 TO :"app_role";
COMMIT;
-- After optional provision.sql succeeds, separately grant its table to this same role:
-- GRANT SELECT,INSERT,UPDATE,DELETE ON public.memory_embedding_value_v2 TO :"app_role";
\else
\echo 'app_role is required; no privileges changed'
\quit 1
\endif
