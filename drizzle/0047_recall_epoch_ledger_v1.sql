-- Additive per-Epoch RECALL delivery ledger. Preserves historical chats, memories and Sessions.
-- Reversible via: DROP TABLE IF EXISTS memory_recall_epoch_delivery_v1;
CREATE TABLE IF NOT EXISTS memory_recall_epoch_delivery_v1 (
  agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
  conversation_id text NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  epoch_key text NOT NULL,
  memory_kind text NOT NULL CHECK (memory_kind IN ('managed_memory','social_person','social_event')),
  memory_id text NOT NULL,
  generation_id text NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
  delivered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, conversation_id, epoch_key, memory_kind, memory_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_recall_epoch_delivery_lookup_v1
  ON memory_recall_epoch_delivery_v1(agent_id, conversation_id, epoch_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_recall_epoch_delivery_gen_v1
  ON memory_recall_epoch_delivery_v1(generation_id);
--> statement-breakpoint
-- Inherit only the existing application's complete reviewer DML role, never PUBLIC or read-only roles.
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE NOT rolsuper
    AND has_table_privilege(oid,'public.memory_reviewer_run_v1','SELECT')
    AND has_table_privilege(oid,'public.memory_reviewer_run_v1','INSERT')
    AND has_table_privilege(oid,'public.memory_reviewer_run_v1','UPDATE')
    AND has_table_privilege(oid,'public.memory_reviewer_run_v1','DELETE')
  LOOP
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.memory_recall_epoch_delivery_v1 TO %I', role_name);
  END LOOP;
END $$;
