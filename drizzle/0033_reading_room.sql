-- Additive private reading domain; no rewrite of existing chat or memory rows.
CREATE TABLE reading_book_v1 (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 title text NOT NULL, author text NOT NULL DEFAULT '', sha256 text NOT NULL,
 original_name text NOT NULL, original_data bytea NOT NULL, chapters jsonb NOT NULL,
 paragraph_count integer NOT NULL CHECK(paragraph_count>0), cover_data bytea, cover_mime text,
 created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 UNIQUE(owner_id,sha256), CHECK(octet_length(original_data)<=16777216)
);
CREATE TABLE reading_binding_v1 (
 agent_id text PRIMARY KEY REFERENCES ai_actor(id) ON DELETE CASCADE,
 owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 conversation_id text REFERENCES conversation(id) ON DELETE SET NULL,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE reading_grant_v1 (
 book_id text NOT NULL REFERENCES reading_book_v1(id) ON DELETE CASCADE,
 agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
 owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 PRIMARY KEY(book_id,agent_id)
);
CREATE TABLE reading_progress_v1 (
 book_id text NOT NULL REFERENCES reading_book_v1(id) ON DELETE CASCADE,
 actor_key text NOT NULL, current_ordinal integer NOT NULL DEFAULT 0 CHECK(current_ordinal>=0),
 max_ordinal integer NOT NULL DEFAULT 0 CHECK(max_ordinal>=0), settings jsonb NOT NULL DEFAULT '{}',
 updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(book_id,actor_key)
);
CREATE TABLE reading_room_v1 (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 book_id text NOT NULL REFERENCES reading_book_v1(id) ON DELETE RESTRICT,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','closing','finished','error')),
 event_seq integer NOT NULL DEFAULT 0, seen_seq integer NOT NULL DEFAULT 0,
 config jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, idle_deadline timestamptz NOT NULL,
 next_random_at timestamptz, finished_at timestamptz
);
CREATE TABLE reading_task_v1 (
 id text PRIMARY KEY, room_id text NOT NULL REFERENCES reading_room_v1(id) ON DELETE RESTRICT,
 owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 agent_id text REFERENCES ai_actor(id) ON DELETE SET NULL,
 parent_conversation_id text REFERENCES conversation(id) ON DELETE SET NULL,
 child_conversation_id text REFERENCES conversation(id) ON DELETE SET NULL,
 binding_snapshot jsonb NOT NULL, runtime_identity text NOT NULL,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','active','paused','closing','summary_ready','delivered','error','cancelled')),
 checkpoint jsonb NOT NULL DEFAULT '{}', checkpoint_seq integer NOT NULL DEFAULT 0,
 model_calls integer NOT NULL DEFAULT 0, max_calls integer NOT NULL DEFAULT 20 CHECK(max_calls BETWEEN 1 AND 200),
 cutoff_seq integer, finish_key text, summary text, summary_generation_id text REFERENCES generation(id) ON DELETE SET NULL,
 delivered_message_id text REFERENCES message(id) ON DELETE SET NULL,
 error_code text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(room_id,agent_id), UNIQUE(delivered_message_id)
);
CREATE TABLE reading_annotation_v1 (
 id text PRIMARY KEY, book_id text NOT NULL REFERENCES reading_book_v1(id) ON DELETE RESTRICT,
 room_id text REFERENCES reading_room_v1(id) ON DELETE SET NULL,
 owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 actor_key text NOT NULL, author_name text NOT NULL, paragraph_id text NOT NULL,
 fingerprint text NOT NULL, ordinal integer NOT NULL CHECK(ordinal>=0),
 start_offset integer NOT NULL CHECK(start_offset>=0), end_offset integer NOT NULL CHECK(end_offset>=start_offset),
 kind text NOT NULL CHECK(kind IN ('highlight','comment','bookmark')),
 content text NOT NULL DEFAULT '', visibility jsonb NOT NULL, reply_to text REFERENCES reading_annotation_v1(id) ON DELETE SET NULL,
 operation_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,actor_key,operation_key)
);
CREATE TABLE reading_event_v1 (
 id text PRIMARY KEY, room_id text NOT NULL REFERENCES reading_room_v1(id) ON DELETE RESTRICT,
 seq integer NOT NULL, task_id text REFERENCES reading_task_v1(id) ON DELETE SET NULL,
 actor_key text NOT NULL, kind text NOT NULL, content text NOT NULL DEFAULT '',
 data jsonb NOT NULL DEFAULT '{}', visible_to jsonb NOT NULL DEFAULT '["human"]',
 spoiler_ordinal integer NOT NULL DEFAULT 0, operation_key text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(room_id,seq),UNIQUE(room_id,actor_key,operation_key)
);
CREATE TABLE reading_work_v1 (
 id text PRIMARY KEY, task_id text NOT NULL REFERENCES reading_task_v1(id) ON DELETE RESTRICT,
 kind text NOT NULL CHECK(kind IN ('message','annotation','random','finish','checkpoint')),
 event_id text REFERENCES reading_event_v1(id) ON DELETE SET NULL, operation_key text NOT NULL,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','completed','failed','skipped','cancelled')),
 available_at timestamptz NOT NULL DEFAULT now(), lease_token text, lease_until timestamptz,
 generation_id text REFERENCES generation(id) ON DELETE SET NULL,
 outbound_started_at timestamptz, error_code text, created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
 UNIQUE(task_id,operation_key)
);
CREATE TABLE reading_summary_delivery_v1 (
 message_id text NOT NULL REFERENCES message(id) ON DELETE CASCADE,
 generation_id text NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
 native_session_id text NOT NULL, delivered_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(message_id,native_session_id)
);
CREATE INDEX reading_work_due_v1 ON reading_work_v1(available_at) WHERE status='queued';
CREATE INDEX reading_work_active_v1 ON reading_work_v1(lease_until) WHERE status='running';
CREATE UNIQUE INDEX reading_work_task_active_v1 ON reading_work_v1(task_id) WHERE status='running';
CREATE INDEX reading_room_expiry_v1 ON reading_room_v1(expires_at) WHERE status IN ('active','paused');
CREATE INDEX reading_annotation_book_v1 ON reading_annotation_v1(book_id,ordinal,id);
CREATE INDEX reading_events_room_v1 ON reading_event_v1(room_id,seq);
--> statement-breakpoint
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='yanlan-v03') THEN
  GRANT SELECT,INSERT,UPDATE,DELETE ON reading_book_v1,reading_binding_v1,reading_grant_v1,reading_progress_v1,
    reading_room_v1,reading_task_v1,reading_annotation_v1,reading_event_v1,reading_work_v1,reading_summary_delivery_v1 TO "yanlan-v03";
 END IF;
END $$;
