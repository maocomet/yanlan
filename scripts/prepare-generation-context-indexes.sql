-- Run with psql in autocommit as the migration role. If interrupted, inspect
-- pg_index.indisvalid before retrying. Do not proceed past an invalid index.
\set ON_ERROR_STOP on
SET lock_timeout = '750ms';
SET statement_timeout = '60s';
CREATE INDEX CONCURRENTLY IF NOT EXISTS generation_message_trigger_message_idx
  ON public.generation_message_link (message_id, generation_id) WHERE is_trigger;
CREATE INDEX CONCURRENTLY IF NOT EXISTS generation_message_trigger_generation_idx
  ON public.generation_message_link (generation_id, message_id) WHERE is_trigger;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_index WHERE indexrelid IN
    ('public.generation_message_trigger_message_idx'::regclass,
     'public.generation_message_trigger_generation_idx'::regclass)
    AND NOT indisvalid) THEN
    RAISE EXCEPTION 'Context trigger-link index is invalid';
  END IF;
END
$$;
