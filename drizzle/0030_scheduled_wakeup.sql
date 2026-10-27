CREATE TABLE wakeup_plan_v1(id text PRIMARY KEY,owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,agent_id text NOT NULL,conversation_id text NOT NULL,version integer NOT NULL DEFAULT 1 CHECK(version>0),config jsonb NOT NULL,enabled boolean NOT NULL DEFAULT false,deleted_at timestamptz,next_at timestamptz,idle_anchor timestamptz,idle_user_seq integer NOT NULL DEFAULT 0,idle_stopped boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX wakeup_due_idx ON wakeup_plan_v1(next_at) WHERE enabled AND deleted_at IS NULL;
CREATE INDEX wakeup_agent_idx ON wakeup_plan_v1(agent_id,created_at);
--> statement-breakpoint
CREATE TABLE wakeup_revision_v1(plan_id text NOT NULL REFERENCES wakeup_plan_v1(id),version integer NOT NULL,config jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(plan_id,version));
--> statement-breakpoint
CREATE TABLE wakeup_run_v1(id text PRIMARY KEY,plan_id text NOT NULL REFERENCES wakeup_plan_v1(id),plan_version integer NOT NULL,owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,agent_id text NOT NULL,conversation_id text NOT NULL,source text NOT NULL CHECK(source IN ('scheduled','test')),scheduled_at timestamptz NOT NULL,available_at timestamptz NOT NULL,deadline timestamptz NOT NULL,config jsonb NOT NULL,status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','waiting','running','sent','silent','skipped','cancelled','failed')),cancel_requested boolean NOT NULL DEFAULT false,test_key text,decision text CHECK(decision IN ('send','silent')),reason text,anchor_user_seq integer NOT NULL DEFAULT 0,generation_id text REFERENCES generation(id) ON DELETE SET NULL,epoch_id text,lease_token text,lease_until timestamptz,outbound_started_at timestamptz,started_at timestamptz,finished_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(plan_id,plan_version,scheduled_at,source));
CREATE UNIQUE INDEX wakeup_test_key_idx ON wakeup_run_v1(plan_id,test_key) WHERE test_key IS NOT NULL;
CREATE UNIQUE INDEX wakeup_running_conversation_idx ON wakeup_run_v1(conversation_id) WHERE status='running';
CREATE UNIQUE INDEX wakeup_running_agent_idx ON wakeup_run_v1(agent_id) WHERE status='running';
CREATE INDEX wakeup_history_idx ON wakeup_run_v1(agent_id,created_at DESC,id DESC);
--> statement-breakpoint
CREATE TABLE wakeup_conversation_v1(conversation_id text PRIMARY KEY,pause_until timestamptz,last_started_at timestamptz);
--> statement-breakpoint
ALTER TABLE message ADD COLUMN hidden boolean NOT NULL DEFAULT false;
ALTER TABLE message ADD COLUMN source_event jsonb;
--> statement-breakpoint
DO $$ BEGIN IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='yanlan-v03')THEN GRANT SELECT,INSERT,UPDATE ON wakeup_plan_v1,wakeup_revision_v1,wakeup_run_v1,wakeup_conversation_v1 TO "yanlan-v03"; END IF; END $$;
