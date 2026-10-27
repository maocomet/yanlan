-- Additive. No original chat/memory/tool/Skill records are rewritten or deleted.
ALTER TABLE conversation ADD COLUMN internal_task_id text, ADD COLUMN current_epoch_id text;
--> statement-breakpoint
ALTER TABLE cc_session_binding ADD COLUMN context_epoch_id text;
--> statement-breakpoint
CREATE TABLE context_epoch_v1 (
 id text PRIMARY KEY,conversation_id text NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
 ordinal integer NOT NULL CHECK(ordinal>0),boundary_user_seq integer NOT NULL CHECK(boundary_user_seq>=0),
 basis_generation_ids jsonb NOT NULL,basis_message_ids jsonb NOT NULL,memory_initialization jsonb,
 task_id text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(conversation_id,ordinal)
);
--> statement-breakpoint
CREATE TABLE rotation_config_v1 (
 agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE RESTRICT,
 conversation_id text REFERENCES conversation(id) ON DELETE SET NULL,skill_id text REFERENCES skill_package_v1(id) ON DELETE RESTRICT,
 enabled boolean NOT NULL DEFAULT false,binding_revision integer NOT NULL DEFAULT 1,
 midnight_prompt text NOT NULL,manual_prompt text NOT NULL,next_target_day date,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE rotation_task_v1 (
 id text PRIMARY KEY,agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE RESTRICT,conversation_id text NOT NULL,
 mode text NOT NULL CHECK(mode IN ('midnight','manual')),target_day date,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','waiting','running','retry_wait','completed','no_new_chat','failed','cancelled')),
 stage text NOT NULL DEFAULT 'queued',attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
 retry_count integer NOT NULL DEFAULT 0 CHECK(retry_count BETWEEN 0 AND 3),lease_token text,
 snapshot jsonb NOT NULL,range_snapshot jsonb,finish_snapshot jsonb,
 cancel_requested boolean NOT NULL DEFAULT false,retry_at timestamptz,lease_until timestamptz,
 epoch_id text,proposal_saved boolean NOT NULL DEFAULT false,rotation_saved boolean NOT NULL DEFAULT false,
 error_code text,events jsonb NOT NULL DEFAULT '[]',
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX rotation_midnight_once_uq ON rotation_task_v1(agent_id,conversation_id,target_day) WHERE mode='midnight';
--> statement-breakpoint
CREATE UNIQUE INDEX rotation_running_conversation_uq ON rotation_task_v1(conversation_id) WHERE status='running';
--> statement-breakpoint
CREATE INDEX rotation_task_pending_idx ON rotation_task_v1(status,retry_at,created_at);
--> statement-breakpoint
CREATE TABLE rotation_part_v1 (
 id text PRIMARY KEY,task_id text NOT NULL REFERENCES rotation_task_v1(id) ON DELETE RESTRICT,
 ordinal integer NOT NULL,phase text NOT NULL CHECK(phase IN ('chunk','final')),
 input_snapshot jsonb NOT NULL,source_ids jsonb NOT NULL,
 generation_id text REFERENCES generation(id) ON DELETE SET NULL,
 result jsonb,status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','completed','failed')),
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(task_id,ordinal)
);
--> statement-breakpoint
CREATE TABLE memory_review_v1 (
 id text PRIMARY KEY,agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE RESTRICT,conversation_id text NOT NULL,
 task_id text NOT NULL REFERENCES rotation_task_v1(id) ON DELETE RESTRICT,
 kind text NOT NULL CHECK(kind IN ('create','append','modify','delete')),
 target_id text,target_version integer,base_snapshot jsonb,payload jsonb NOT NULL,source_ids jsonb NOT NULL,
 dedupe_hash text NOT NULL CHECK(dedupe_hash ~ '^[a-f0-9]{64}$'),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','pending','approved','rejected')),
 version integer NOT NULL DEFAULT 1,applied_memory_id text,audit jsonb NOT NULL DEFAULT '[]',
 created_at timestamptz NOT NULL DEFAULT now(),reviewed_at timestamptz,
 UNIQUE(agent_id,dedupe_hash)
);
--> statement-breakpoint
CREATE INDEX memory_review_pending_idx ON memory_review_v1(agent_id,status,created_at);
--> statement-breakpoint
CREATE FUNCTION rotation_detach_conversation_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
  IF OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NULL THEN RETURN NEW; END IF;
 END IF;
 UPDATE rotation_config_v1 SET conversation_id=NULL,enabled=false,binding_revision=binding_revision+1,updated_at=now() WHERE conversation_id=OLD.id;
 UPDATE rotation_task_v1 SET cancel_requested=true,status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,updated_at=now() WHERE conversation_id=OLD.id AND status IN ('queued','waiting','retry_wait','running');
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
--> statement-breakpoint
CREATE TRIGGER rotation_detach_conversation_v1 BEFORE DELETE OR UPDATE OF deleted_at ON conversation FOR EACH ROW EXECUTE FUNCTION rotation_detach_conversation_v1();
