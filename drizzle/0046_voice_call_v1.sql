-- Additive persistence for Yanlan built-in AI Voice Call V1 (P1-P3).
-- Reversible via: DROP TABLE IF EXISTS call_turn_v1, call_session_v1 CASCADE;
CREATE TABLE IF NOT EXISTS call_session_v1 (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES ai_actor(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
  operation_key text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  end_reason text CHECK (end_reason IN ('user_hangup', 'assistant_hangup', 'idle_timeout', 'conflict', 'error')),
  started_event_injected_generation_id text,
  ended_event_pending boolean NOT NULL DEFAULT false,
  ended_event_injected_generation_id text,
  rotation_deferred boolean NOT NULL DEFAULT false,
  deferred_epoch_key text,
  post_call_text_rounds_required integer NOT NULL DEFAULT 0 CHECK (post_call_text_rounds_required >= 0),
  post_call_text_rounds_completed integer NOT NULL DEFAULT 0 CHECK (post_call_text_rounds_completed >= 0),
  post_call_generation_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  active_turn_id text,
  last_user_speech_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS call_session_single_active_conv_v1
  ON call_session_v1(conversation_id)
  WHERE status = 'active';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS call_session_conv_op_key_v1
  ON call_session_v1(conversation_id, operation_key)
  WHERE operation_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS call_session_active_idle_v1
  ON call_session_v1(status, last_user_speech_at)
  WHERE status = 'active';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS call_session_conv_ended_v1
  ON call_session_v1(conversation_id, ended_at DESC)
  WHERE status = 'ended';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS call_turn_v1 (
  id text PRIMARY KEY,
  call_id text NOT NULL REFERENCES call_session_v1(id) ON DELETE CASCADE,
  conversation_id text NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  turn_seq integer NOT NULL CHECK (turn_seq > 0),
  idempotency_key text NOT NULL,
  user_message_id text REFERENCES message(id) ON DELETE SET NULL,
  assistant_message_id text REFERENCES message(id) ON DELETE SET NULL,
  generation_id text REFERENCES generation(id) ON DELETE SET NULL,
  transcript_text text NOT NULL DEFAULT '',
  transcript_source text,
  tone_data jsonb,
  raw_text text NOT NULL DEFAULT '',
  speakable_text text NOT NULL DEFAULT '',
  tts_segments jsonb NOT NULL DEFAULT '[]'::jsonb,
  played_segment_index integer NOT NULL DEFAULT -1,
  played_char_offset integer NOT NULL DEFAULT 0,
  heard_text text NOT NULL DEFAULT '',
  unheard_text text NOT NULL DEFAULT '',
  interrupted boolean NOT NULL DEFAULT false,
  interrupted_at timestamptz,
  interrupt_reminded_generation_id text,
  assistant_hangup_requested boolean NOT NULL DEFAULT false,
  assistant_hangup_cancelled boolean NOT NULL DEFAULT false,
  using_tool text,
  status text NOT NULL DEFAULT 'transcribing' CHECK (status IN ('transcribing', 'generating', 'speaking', 'completed', 'interrupted', 'failed')),
  error_code text,
  timings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_id, turn_seq),
  UNIQUE (call_id, idempotency_key)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS call_turn_conv_unreminded_v1
  ON call_turn_v1(conversation_id, created_at)
  WHERE interrupted = true AND interrupt_reminded_generation_id IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS call_turn_gen_v1
  ON call_turn_v1(generation_id)
  WHERE generation_id IS NOT NULL;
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
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.call_session_v1,public.call_turn_v1 TO %I', role_name);
  END LOOP;
END $$;
