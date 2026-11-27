-- Additive, backward-compatible migration for Message Time Awareness V1 and Native Screen Usage (Option B).
-- Preserves all historical chats, memories, wakeups, calls, and Sessions without rewriting existing rows.
ALTER TABLE public.message ADD COLUMN IF NOT EXISTS time_context_v1 jsonb;
--> statement-breakpoint
ALTER TABLE public.wakeup_run_v1 ADD COLUMN IF NOT EXISTS time_context_v1 jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS public.screen_usage_device_v1 (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES public.user_account(id) ON DELETE CASCADE,
  device_session_id text REFERENCES public.device_session(id) ON DELETE SET NULL,
  installation_id text NOT NULL,
  device_label text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT true,
  sync_secret_hash text,
  revoked_at timestamptz,
  last_synced_at timestamptz,
  last_collected_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, installation_id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS public.screen_usage_daily_v1 (
  owner_id text NOT NULL REFERENCES public.user_account(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES public.screen_usage_device_v1(id) ON DELETE CASCADE,
  day_date text NOT NULL CHECK (day_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  collected_at timestamptz NOT NULL,
  coverage_start_at timestamptz,
  coverage_end_at timestamptz,
  completeness text NOT NULL CHECK (completeness IN ('complete', 'partial', 'unavailable')),
  screen_interactive_ms bigint CHECK (screen_interactive_ms IS NULL OR (screen_interactive_ms >= 0 AND screen_interactive_ms <= 86400000)),
  unlock_count integer CHECK (unlock_count IS NULL OR (unlock_count >= 0 AND unlock_count <= 100000)),
  last_screen_activity_at timestamptz,
  last_screen_activity_type text,
  apps jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, device_id, day_date)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS screen_usage_device_owner_active_idx
  ON public.screen_usage_device_v1 (owner_id, enabled, revoked_at, last_synced_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS screen_usage_daily_owner_device_day_idx
  ON public.screen_usage_daily_v1 (owner_id, device_id, day_date DESC);
--> statement-breakpoint
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE NOT rolsuper AND (
    rolname IN ('yanlan-v03','yanlan_app') OR (
      has_table_privilege(oid,'public.message','SELECT') AND
      has_table_privilege(oid,'public.message','INSERT') AND
      has_table_privilege(oid,'public.message','UPDATE') AND
      has_table_privilege(oid,'public.message','DELETE')
    )
  ) LOOP
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.screen_usage_device_v1,public.screen_usage_daily_v1 TO %I', role_name);
  END LOOP;
END $$;
