-- Additive, backward-compatible migration for Universal Pre-Registered MCP OAuth Clients:
-- Stores per-server OAuth client metadata and encrypted client_secret (never returned in DTOs).

CREATE TABLE IF NOT EXISTS public.mcp_oauth_client_v1 (
  server_id text PRIMARY KEY REFERENCES public.mcp_server(id) ON DELETE CASCADE,
  mode text NOT NULL CONSTRAINT mcp_oauth_client_v1_mode_check CHECK (mode IN ('dcr','preregistered_public','preregistered_confidential')),
  provider_profile text NOT NULL DEFAULT 'generic' CONSTRAINT mcp_oauth_client_v1_provider_profile_check CHECK (provider_profile IN ('generic','google_workspace')),
  client_id text NOT NULL,
  client_secret_ciphertext text,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE NOT rolsuper AND (
    rolname IN ('yanlan-v03','yanlan_app') OR (
      has_table_privilege(oid,'public.mcp_server','SELECT') AND
      has_table_privilege(oid,'public.mcp_server','INSERT') AND
      has_table_privilege(oid,'public.mcp_server','UPDATE') AND
      has_table_privilege(oid,'public.mcp_server','DELETE')
    )
  ) LOOP
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.mcp_oauth_client_v1 TO %I', role_name);
  END LOOP;
END $$;
