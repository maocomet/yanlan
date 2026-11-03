-- Run ONLY in an approved database, after an administrator has independently installed pgvector.
-- No CREATE EXTENSION, no grants to PUBLIC, no production role name embedded here.
BEGIN;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_extension WHERE extname='vector' AND extnamespace='public'::regnamespace)
 THEN RAISE EXCEPTION 'pgvector in public is required; core keyword recall remains available'; END IF;
END $$;
CREATE TABLE IF NOT EXISTS public.memory_embedding_value_v2 (
 agent_id text NOT NULL, memory_id text NOT NULL, fingerprint text NOT NULL,
 embedding public.vector NOT NULL CHECK(public.vector_dims(embedding) BETWEEN 1 AND 16000),
 PRIMARY KEY(agent_id,memory_id),
 FOREIGN KEY(agent_id,memory_id) REFERENCES memory_embedding_index_v2(agent_id,memory_id) ON DELETE CASCADE
);
REVOKE ALL ON public.memory_embedding_value_v2 FROM PUBLIC;
COMMIT;
-- Grant SELECT/INSERT/UPDATE/DELETE to the effective application role separately, using a safely quoted role.
