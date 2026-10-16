CREATE TABLE agent_settings_v03 (agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE CASCADE, config jsonb NOT NULL DEFAULT '{"memory":"off","tools":{}}', updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE TABLE managed_memory (id text PRIMARY KEY, agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE RESTRICT, space text NOT NULL CHECK(space IN ('LINK','EXISTENCE','DAILY')), section text NOT NULL CHECK(section IN ('AI_PROFILE','USER_PROFILE','ANNIVERSARIES','AGREEMENTS','INTIMACY','AI_OPINIONS','USER_OPINIONS','DAILY')), type text NOT NULL CHECK(type IN ('NORMAL','OPINION')), title text NOT NULL, content text NOT NULL DEFAULT '', keywords jsonb NOT NULL DEFAULT '[]', read_policy text NOT NULL CHECK(read_policy IN ('ALWAYS','RECALL','MANUAL')), fixed_slot text, created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),deleted_at timestamptz, UNIQUE(agent_id,fixed_slot), UNIQUE(id,agent_id), CHECK(fixed_slot IS NULL OR (fixed_slot=section AND read_policy='ALWAYS' AND type='NORMAL')), CHECK(read_policy<>'RECALL' OR jsonb_array_length(keywords)>0));
--> statement-breakpoint
CREATE INDEX managed_memory_agent ON managed_memory(agent_id,updated_at);
--> statement-breakpoint
CREATE TABLE memory_append_v03(id text PRIMARY KEY,memory_id text NOT NULL REFERENCES managed_memory(id) ON DELETE RESTRICT,content text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE TABLE memory_revision_v03(id text PRIMARY KEY,memory_id text NOT NULL REFERENCES managed_memory(id) ON DELETE RESTRICT,old_content text NOT NULL,new_content text NOT NULL,reason text NOT NULL CHECK(length(trim(reason))>0),source text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE TABLE memory_mutation_v03(id text PRIMARY KEY,agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE RESTRICT,memory_id text NOT NULL,action text NOT NULL,before_state jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE TABLE social_person_v03(id text PRIMARY KEY,agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE RESTRICT,owner text NOT NULL CHECK(owner IN ('ASSISTANT','USER')),data jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),deleted_at timestamptz,UNIQUE(id,agent_id));
--> statement-breakpoint
CREATE TABLE social_event_v03(id text PRIMARY KEY,agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE RESTRICT,person_id text NOT NULL,title text NOT NULL,content text NOT NULL,keywords jsonb NOT NULL DEFAULT '[]',occurred_at bigint,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),deleted_at timestamptz,FOREIGN KEY(person_id,agent_id) REFERENCES social_person_v03(id,agent_id) ON DELETE RESTRICT);
