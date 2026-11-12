CREATE TABLE artifact_grant_v1 (
 agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE CASCADE,
 enabled boolean NOT NULL DEFAULT false, version integer NOT NULL DEFAULT 1 CHECK(version>0), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE artifact_draft_v1 (
 id text PRIMARY KEY, generation_id text NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
 agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
 owner_user_id text NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
 grant_version integer NOT NULL, format text NOT NULL CHECK(format IN ('pdf','md','txt')),
 filename text NOT NULL, title text NOT NULL DEFAULT '', page_size text NOT NULL DEFAULT 'A4' CHECK(page_size IN ('A4','A5','Letter')),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','rendering','ready','aborted','failed')),
 next_sequence integer NOT NULL DEFAULT 0 CHECK(next_sequence>=0), source_bytes integer NOT NULL DEFAULT 0 CHECK(source_bytes BETWEEN 0 AND 524288),
 asset_id text REFERENCES attachment_asset(id) ON DELETE SET NULL,
 storage_key text NOT NULL UNIQUE, finalize_token text, lease_until timestamptz, cleaned_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
 UNIQUE(generation_id,filename)
);
CREATE INDEX artifact_draft_expiry_v1 ON artifact_draft_v1(expires_at) WHERE status<>'ready';
CREATE INDEX artifact_draft_agent_v1 ON artifact_draft_v1(agent_id,status);
--> statement-breakpoint
CREATE TABLE artifact_chunk_v1 (
 draft_id text NOT NULL REFERENCES artifact_draft_v1(id) ON DELETE CASCADE,
 sequence integer NOT NULL CHECK(sequence BETWEEN 0 AND 255), content text NOT NULL CHECK(octet_length(content)<=8192),
 sha256 text NOT NULL, PRIMARY KEY(draft_id,sequence)
);
--> statement-breakpoint
-- Inherit the actual application roles that can write existing attachment assets, not migration-admin only.
DO $$ DECLARE r record; BEGIN
 FOR r IN SELECT DISTINCT grantee FROM information_schema.role_table_grants WHERE table_schema='public' AND table_name='attachment_asset' AND privilege_type='INSERT' AND grantee<>'PUBLIC' LOOP
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON artifact_grant_v1,artifact_draft_v1,artifact_chunk_v1 TO %I',r.grantee);
 END LOOP;
END $$;
