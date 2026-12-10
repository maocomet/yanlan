CREATE INDEX IF NOT EXISTS cc_generation_run_active_conversation_idx
  ON public.cc_generation_run (conversation_id, generation_id)
  WHERE status IN ('planned', 'running');
