-- Additive, backward-compatible migration for Memory Tool Usability V1:
-- 1. Soft-delete / supersede columns on memory_append_v03 so individual appends can be edited/deleted without bumping append_epoch.
-- 2. Per-generation scoped read-basis table memory_tool_read_basis_v1.
-- 3. Transactional tool mutation idempotency table memory_tool_idempotency_v1.

ALTER TABLE public.memory_append_v03 ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
--> statement-breakpoint
ALTER TABLE public.memory_append_v03 ADD COLUMN IF NOT EXISTS superseded_by text;
--> statement-breakpoint
ALTER TABLE public.memory_append_v03 ADD COLUMN IF NOT EXISTS original_append_id text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_append_live_idx
  ON public.memory_append_v03 (memory_id, append_epoch, created_at, id)
  WHERE deleted_at IS NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS public.memory_tool_read_basis_v1 (
  scope_key text NOT NULL,
  generation_id text NOT NULL,
  conversation_id text NOT NULL,
  agent_id text NOT NULL,
  entity_kind text NOT NULL CHECK (entity_kind IN ('memory','social_person','social_event','memory_todo')),
  entity_id text NOT NULL,
  read_version integer NOT NULL,
  append_epoch integer NOT NULL DEFAULT 0,
  content_hash text NOT NULL,
  snapshot jsonb NOT NULL,
  complete boolean NOT NULL DEFAULT true,
  source_tool_call_id text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, entity_kind, entity_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_tool_read_basis_gen_idx
  ON public.memory_tool_read_basis_v1 (generation_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_tool_read_basis_updated_idx
  ON public.memory_tool_read_basis_v1 (updated_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS public.memory_tool_idempotency_v1 (
  agent_id text NOT NULL,
  operation_key text NOT NULL,
  request_hash text NOT NULL,
  tool_name text NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, operation_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_tool_idempotency_created_idx
  ON public.memory_tool_idempotency_v1 (created_at);
--> statement-breakpoint
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE NOT rolsuper AND (
    rolname IN ('yanlan-v03','yanlan_app') OR (
      has_table_privilege(oid,'public.managed_memory','SELECT') AND
      has_table_privilege(oid,'public.managed_memory','INSERT') AND
      has_table_privilege(oid,'public.managed_memory','UPDATE') AND
      has_table_privilege(oid,'public.managed_memory','DELETE')
    )
  ) LOOP
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.memory_tool_read_basis_v1,public.memory_tool_idempotency_v1 TO %I', role_name);
  END LOOP;
END $$;
