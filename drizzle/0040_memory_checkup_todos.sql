-- Independent read-only checkup domain. No trigger or grant on authoritative memories.
CREATE TABLE memory_check_config_v2 (
 agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE CASCADE,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), enabled boolean NOT NULL DEFAULT false,
 timezone text NOT NULL DEFAULT 'Asia/Shanghai',
 old_quota integer NOT NULL DEFAULT 5 CHECK(old_quota BETWEEN 0 AND 5),
 long_quota integer NOT NULL DEFAULT 5 CHECK(long_quota BETWEEN 0 AND 5),
 pair_quota integer NOT NULL DEFAULT 2 CHECK(pair_quota BETWEEN 0 AND 2),
 daily_cap integer NOT NULL DEFAULT 10 CHECK(daily_cap BETWEEN 1 AND 10),
 active_cap integer NOT NULL DEFAULT 10 CHECK(active_cap BETWEEN 1 AND 10),
 request_limit integer NOT NULL DEFAULT 1 CHECK(request_limit BETWEEN 1 AND 3),
 token_limit integer NOT NULL DEFAULT 12000 CHECK(token_limit BETWEEN 1000 AND 12000),
 output_limit integer NOT NULL DEFAULT 2000 CHECK(output_limit BETWEEN 256 AND 4000),
 next_due_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE memory_check_run_v2 (
 id text PRIMARY KEY, agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
 target_day date NOT NULL, timezone text NOT NULL, config_version integer NOT NULL,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','retry_wait','paused','completed','partial','failed','skipped','cancelled','uncertain')),
 snapshot jsonb NOT NULL DEFAULT '{}', candidates jsonb NOT NULL DEFAULT '[]',
 cursor integer NOT NULL DEFAULT 0 CHECK(cursor>=0), attempts integer NOT NULL DEFAULT 0,
 requests integer NOT NULL DEFAULT 0 CHECK(requests BETWEEN 0 AND 3), reserved_tokens integer NOT NULL DEFAULT 0,
 lease_token text, lease_until timestamptz, retry_at timestamptz, outbound_started_at timestamptz,
 semantic_result jsonb, metrics jsonb NOT NULL DEFAULT '{}', error_code text,
 created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(agent_id,target_day), UNIQUE(id,agent_id)
);
--> statement-breakpoint
CREATE TABLE memory_check_item_v2 (
 agent_id text NOT NULL, memory_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('stale_review','too_long','semantic')),
 memory_version integer NOT NULL, content_hash text NOT NULL,
 last_reviewed_at timestamptz NOT NULL, run_id text NOT NULL,
 PRIMARY KEY(agent_id,memory_id,kind),
 FOREIGN KEY(memory_id,agent_id) REFERENCES managed_memory(id,agent_id) ON DELETE CASCADE,
 FOREIGN KEY(run_id,agent_id) REFERENCES memory_check_run_v2(id,agent_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE memory_todo_v2 (
 id text PRIMARY KEY, agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
 run_id text NOT NULL, issue_key text NOT NULL, kinds jsonb NOT NULL,
 memory_refs jsonb NOT NULL, evidence jsonb NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','deferred','handled','kept','expired')),
 version integer NOT NULL DEFAULT 1 CHECK(version>0), fingerprint text NOT NULL,
 created_day date NOT NULL, defer_until timestamptz, resolution jsonb, previous_id text,
 created_at timestamptz NOT NULL DEFAULT now(), checked_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz,
 UNIQUE(id,agent_id), FOREIGN KEY(run_id,agent_id) REFERENCES memory_check_run_v2(id,agent_id) ON DELETE CASCADE,
 CHECK(jsonb_array_length(memory_refs) BETWEEN 1 AND 4), CHECK(jsonb_array_length(kinds) BETWEEN 1 AND 4)
);
--> statement-breakpoint
CREATE UNIQUE INDEX memory_todo_active_issue_v2 ON memory_todo_v2(agent_id,issue_key) WHERE status IN ('pending','deferred');
CREATE INDEX memory_todo_agent_status_v2 ON memory_todo_v2(agent_id,status,id);
CREATE INDEX memory_todo_daily_v2 ON memory_todo_v2(agent_id,created_day);
CREATE INDEX memory_check_due_v2 ON memory_check_config_v2(next_due_at) WHERE enabled;
CREATE INDEX memory_check_pending_v2 ON memory_check_run_v2(status,retry_at,created_at);
--> statement-breakpoint
CREATE TABLE memory_todo_event_v2 (
 id text PRIMARY KEY, agent_id text NOT NULL, todo_id text NOT NULL,
 event_key text NOT NULL, request_hash text NOT NULL, action text NOT NULL,
 actor text NOT NULL, before_state jsonb, after_state jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(agent_id,event_key),
 FOREIGN KEY(todo_id,agent_id) REFERENCES memory_todo_v2(id,agent_id) ON DELETE CASCADE
);
