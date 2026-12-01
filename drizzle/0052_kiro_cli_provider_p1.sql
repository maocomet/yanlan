-- Additive, backward-compatible migration for Kiro CLI provider P1.
-- Strictly isolated from cc_session_binding / cc_generation_run; safe when Kiro toggle is OFF.

ALTER TABLE public."runtime_config" DROP CONSTRAINT IF EXISTS "runtime_config_runtime_type_check";
--> statement-breakpoint
ALTER TABLE public."runtime_config" ADD CONSTRAINT "runtime_config_runtime_type_check"
  CHECK ("runtime_type" in ('openrouter','glm','external','deepseek','openai-compatible','elevenlabs','fish-audio','kiro-cli'));
--> statement-breakpoint
ALTER TABLE public."generation_usage" ADD COLUMN IF NOT EXISTS "provider" text;
--> statement-breakpoint
ALTER TABLE public."generation_usage" ADD COLUMN IF NOT EXISTS "credits" text;
--> statement-breakpoint
ALTER TABLE public."generation_usage" ADD COLUMN IF NOT EXISTS "runtime_elapsed_ms" integer;
--> statement-breakpoint
ALTER TABLE public."generation_usage" ADD COLUMN IF NOT EXISTS "context_usage_percent" double precision;
--> statement-breakpoint
ALTER TABLE public."generation_usage" ADD COLUMN IF NOT EXISTS "usage_provenance" jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS public."kiro_session_binding" (
  "conversation_id" text PRIMARY KEY REFERENCES public."conversation"("id") ON DELETE CASCADE,
  "kiro_session_id" text,
  "cwd" text NOT NULL,
  "config_hash" text NOT NULL,
  "context_epoch_id" text,
  "last_message_id" text,
  "status" text NOT NULL DEFAULT 'new' CONSTRAINT "kiro_session_binding_status_check" CHECK ("status" in ('new','idle','busy','invalidated','failed')),
  "active_generation_id" text REFERENCES public."generation"("id") ON DELETE SET NULL,
  "process_id" integer,
  "last_seen_at" timestamptz NOT NULL DEFAULT now(),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kiro_session_binding_session_uq"
  ON public."kiro_session_binding" ("kiro_session_id")
  WHERE "kiro_session_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kiro_session_binding_active_generation_uq"
  ON public."kiro_session_binding" ("active_generation_id")
  WHERE "active_generation_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS public."kiro_generation_run" (
  "generation_id" text PRIMARY KEY REFERENCES public."generation"("id") ON DELETE CASCADE,
  "conversation_id" text NOT NULL REFERENCES public."conversation"("id") ON DELETE CASCADE,
  "session_mode" text NOT NULL CONSTRAINT "kiro_generation_run_session_mode_check" CHECK ("session_mode" in ('new','load','reuse')),
  "requested_session_id" text,
  "resolved_session_id" text,
  "config_hash" text NOT NULL,
  "status" text NOT NULL DEFAULT 'planned' CONSTRAINT "kiro_generation_run_status_check" CHECK ("status" in ('planned','running','completed','failed','aborted')),
  "error_code" text,
  "last_seen_at" timestamptz NOT NULL DEFAULT now(),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kiro_generation_run_conversation_created_idx"
  ON public."kiro_generation_run" ("conversation_id", "created_at");
--> statement-breakpoint
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE NOT rolsuper AND (
    rolname IN ('yanlan-v03','yanlan_app') OR (
      has_table_privilege(oid,'public.conversation','SELECT') AND
      has_table_privilege(oid,'public.conversation','INSERT') AND
      has_table_privilege(oid,'public.conversation','UPDATE') AND
      has_table_privilege(oid,'public.conversation','DELETE')
    )
  ) LOOP
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.kiro_session_binding TO %I', role_name);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.kiro_generation_run TO %I', role_name);
  END LOOP;
END $$;
