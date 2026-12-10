-- PostgreSQL adds these constant defaults without rewriting the table or its TOAST values.
ALTER TABLE public.generation
  ADD COLUMN context_indexed boolean NOT NULL DEFAULT false,
  ADD COLUMN context_epoch_id text,
  ADD COLUMN context_is_wakeup boolean NOT NULL DEFAULT false,
  ADD COLUMN context_is_shared_reading boolean NOT NULL DEFAULT false,
  ADD COLUMN context_is_maintenance boolean NOT NULL DEFAULT false,
  ADD COLUMN context_has_recall boolean NOT NULL DEFAULT false,
  ADD COLUMN context_compacted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- All writers, including an older backend after rollback, continue to update this projection.
-- Do not change runtime_snapshot, including on backfill.
CREATE FUNCTION public.generation_index_context_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  SELECT snapshot.context_epoch_id,
    coalesce(snapshot.reading->>'sharedConversation' = 'true', false),
    coalesce(snapshot.memory_recall->>'renderedReference' IS NOT NULL, false),
    coalesce(snapshot.native_context_visibility = 'compacted-unverified', false)
  INTO NEW.context_epoch_id, NEW.context_is_shared_reading, NEW.context_has_recall, NEW.context_compacted
  FROM jsonb_to_record(
    CASE WHEN jsonb_typeof(NEW.runtime_snapshot) = 'object' THEN NEW.runtime_snapshot ELSE '{}'::jsonb END
  ) AS snapshot(context_epoch_id text, reading jsonb, memory_recall jsonb, native_context_visibility text);
  NEW.context_is_wakeup := NEW.runtime_snapshot ? 'wakeup';
  NEW.context_is_maintenance := NEW.runtime_snapshot->'maintenance_task_id' IS NOT NULL;
  NEW.context_indexed := true;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER generation_index_context_v1
  BEFORE INSERT OR UPDATE OF runtime_snapshot, context_indexed ON public.generation
  FOR EACH ROW EXECUTE FUNCTION public.generation_index_context_v1();
--> statement-breakpoint
CREATE INDEX generation_context_epoch_idx
  ON public.generation (conversation_id, context_epoch_id, created_at, id)
  WHERE context_indexed;
--> statement-breakpoint
CREATE INDEX generation_context_unindexed_idx
  ON public.generation (conversation_id, id)
  WHERE NOT context_indexed;
--> statement-breakpoint
CREATE INDEX generation_context_backfill_idx
  ON public.generation (id) WHERE NOT context_indexed;
--> statement-breakpoint
CREATE INDEX generation_context_compacted_idx
  ON public.generation (conversation_id, (coalesce(nullif(btrim(context_epoch_id), ''), '__initial__')), created_at, id)
  WHERE context_indexed AND context_compacted;
--> statement-breakpoint
CREATE INDEX generation_context_recall_idx
  ON public.generation (conversation_id, (coalesce(nullif(btrim(context_epoch_id), ''), '__initial__')), created_at, id)
  WHERE context_indexed AND context_has_recall AND NOT context_is_maintenance AND status = 'completed';
--> statement-breakpoint
CREATE INDEX generation_context_synthetic_idx
  ON public.generation (conversation_id, (coalesce(context_epoch_id, '')), id)
  WHERE context_indexed AND (context_is_wakeup OR context_is_shared_reading);
--> statement-breakpoint
-- On a live database these two link indexes can be pre-built CONCURRENTLY using
-- scripts/prepare-generation-context-indexes.sql before the transactional journal runner.
CREATE INDEX IF NOT EXISTS generation_message_trigger_message_idx
  ON public.generation_message_link (message_id, generation_id) WHERE is_trigger;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS generation_message_trigger_generation_idx
  ON public.generation_message_link (generation_id, message_id) WHERE is_trigger;
--> statement-breakpoint
CREATE INDEX cc_generation_run_requested_resume_idx
  ON public.cc_generation_run (requested_session_id, generation_id) WHERE session_mode = 'resume';
--> statement-breakpoint
CREATE INDEX kiro_generation_run_resolved_session_idx
  ON public.kiro_generation_run (resolved_session_id, generation_id) WHERE resolved_session_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX message_time_user_predecessor_idx
  ON public.message (conversation_id, conversation_seq)
  WHERE author_kind = 'user' AND role = 'user' AND NOT hidden;
--> statement-breakpoint
CREATE INDEX message_time_assistant_predecessor_idx
  ON public.message (conversation_id, conversation_seq)
  WHERE author_kind = 'ai' AND role = 'assistant' AND status = 'complete' AND NOT hidden;
--> statement-breakpoint
CREATE INDEX wakeup_run_time_predecessor_idx
  ON public.wakeup_run_v1 (conversation_id, started_at)
  WHERE started_at IS NOT NULL AND status IN ('running', 'sent', 'silent', 'failed', 'cancelled');
