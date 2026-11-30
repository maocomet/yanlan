-- Additive, backward-compatible migration for persistent atomic MCP OAuth state storage:
-- Stores only SHA-256 state/code hashes and encrypted PKCE code_verifier (wiped on claim).

CREATE TABLE IF NOT EXISTS public.mcp_oauth_state_v1 (
  state_hash text PRIMARY KEY,
  server_id text NOT NULL REFERENCES public.mcp_server(id) ON DELETE CASCADE,
  user_key text NOT NULL,
  redirect_uri text NOT NULL,
  verifier_ciphertext text,
  client_id text NOT NULL,
  auth_mode text NOT NULL CONSTRAINT mcp_oauth_state_v1_auth_mode_check CHECK (auth_mode IN ('dcr','preregistered_public','preregistered_confidential')),
  provider_profile text NOT NULL DEFAULT 'generic' CONSTRAINT mcp_oauth_state_v1_provider_profile_check CHECK (provider_profile IN ('generic','google_workspace')),
  token_endpoint_auth_method text NOT NULL DEFAULT 'none' CONSTRAINT mcp_oauth_state_v1_auth_method_check CHECK (token_endpoint_auth_method IN ('none','client_secret_post','client_secret_basic')),
  token_endpoint text NOT NULL,
  revocation_endpoint text,
  issuer text NOT NULL,
  resource text NOT NULL,
  scope text,
  enabled_at_start integer NOT NULL,
  status text NOT NULL DEFAULT 'pending' CONSTRAINT mcp_oauth_state_v1_status_check CHECK (status IN ('pending','processing','completed','failed')),
  code_hash text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mcp_oauth_state_v1_server_idx ON public.mcp_oauth_state_v1 (server_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mcp_oauth_state_v1_expires_idx ON public.mcp_oauth_state_v1 (expires_at);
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
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.mcp_oauth_state_v1 TO %I', role_name);
  END LOOP;
END $$;
