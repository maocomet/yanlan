-- Additive sticker library, dedicated optional sticker embedding model config, and persisted message sticker resolutions.
-- Isolated from managed_memory and memory_function_model_v2 tables.
CREATE TABLE IF NOT EXISTS sticker_asset_v1 (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT '',
  normalized_name text NOT NULL DEFAULT '',
  aliases jsonb NOT NULL DEFAULT '[]',
  mime_type text NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/gif','image/webp','image/svg+xml')),
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  sha256 text NOT NULL,
  storage_key text NOT NULL,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','deleted')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  embedding_text_hash text,
  embedding_fingerprint text,
  embedding_dimensions integer,
  embedding_vector jsonb,
  embedding_state text NOT NULL DEFAULT 'none' CHECK (embedding_state IN ('none','queued','running','ready','stale','failed')),
  embedding_error_code text,
  embedding_updated_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sticker_asset_owner_active_v1 ON sticker_asset_v1(owner_user_id, created_at DESC, id DESC) WHERE deleted_at IS NULL AND status = 'ready';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sticker_asset_owner_norm_v1 ON sticker_asset_v1(owner_user_id, normalized_name) WHERE deleted_at IS NULL AND status = 'ready';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sticker_function_model_v1 (
  owner_user_id text PRIMARY KEY REFERENCES user_account(id) ON DELETE CASCADE,
  selection jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  verified_fingerprint text,
  verified_dimensions integer,
  verified_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS message_sticker_v1 (
  message_id text NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  content_hash text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  generation_id text,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  segments jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, content_hash)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS message_sticker_conv_v1 ON message_sticker_v1(conversation_id);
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
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.sticker_asset_v1,public.sticker_function_model_v1,public.message_sticker_v1 TO %I', role_name);
  END LOOP;
END $$;
