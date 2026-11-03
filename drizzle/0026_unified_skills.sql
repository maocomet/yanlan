-- Additive only. Immutable bytes stay available to frozen Generations and retries after library deletion.
CREATE TABLE skill_package_v1 (
 id text PRIMARY KEY,
 owner_user_id text NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
 name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
 description text NOT NULL CHECK (length(description) BETWEEN 1 AND 1024),
 version text NOT NULL CHECK (version ~ '^[a-f0-9]{64}$'),
 source jsonb NOT NULL,
 manifest jsonb NOT NULL,
 size_bytes integer NOT NULL CHECK(size_bytes BETWEEN 1 AND 16777216),
 enabled boolean NOT NULL DEFAULT true,
 deleted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX skill_package_live_name_uq ON skill_package_v1(owner_user_id,name) WHERE deleted_at IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX skill_package_live_hash_uq ON skill_package_v1(owner_user_id,version) WHERE deleted_at IS NULL;
--> statement-breakpoint
CREATE TABLE skill_file_v1 (
 skill_id text NOT NULL REFERENCES skill_package_v1(id) ON DELETE RESTRICT,
 path text NOT NULL,
 bytes bytea NOT NULL CHECK(octet_length(bytes)<=1048576),
 sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 readable boolean NOT NULL,
 PRIMARY KEY(skill_id,path)
);
--> statement-breakpoint
CREATE TABLE agent_skill_v1 (
 agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
 skill_id text NOT NULL REFERENCES skill_package_v1(id) ON DELETE RESTRICT,
 enabled boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(agent_id,skill_id)
);
