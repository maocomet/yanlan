\set ON_ERROR_STOP on
-- Explicit role names. This file never creates roles, passwords or external connections.
BEGIN;
GRANT SELECT ON ai_actor,agent_settings_v03,managed_memory,memory_append_v03,memory_mutation_v03,
 memory_relation_v2,memory_embedding_index_v2,memory_function_model_v2,memory_retrieval_config_v2,
 provider_connection,provider_model,generation,
 memory_check_config_v2,memory_check_run_v2,memory_check_item_v2,memory_todo_v2,memory_todo_event_v2
 TO :"reader_role", :"worker_role";
GRANT INSERT,UPDATE ON memory_check_run_v2,memory_check_item_v2,memory_todo_v2 TO :"worker_role";
GRANT INSERT ON memory_todo_event_v2 TO :"worker_role";
GRANT UPDATE(next_due_at) ON memory_check_config_v2 TO :"worker_role";
-- Normal authenticated management/tool APIs. No new grants on authoritative memory tables.
GRANT SELECT,INSERT,UPDATE ON memory_check_config_v2,memory_check_run_v2,memory_check_item_v2,memory_todo_v2 TO :"app_role";
GRANT SELECT,INSERT ON memory_todo_event_v2 TO :"app_role";
-- Optional vector values must already have been provisioned; a missing table is normal.
SELECT 'GRANT SELECT ON public.memory_embedding_value_v2 TO '||quote_ident(:'reader_role')||';'
 WHERE to_regclass('public.memory_embedding_value_v2') IS NOT NULL \gexec
COMMIT;
