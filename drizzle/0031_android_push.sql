CREATE TABLE android_push_device_v1 (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 session_id text REFERENCES device_session(id) ON DELETE SET NULL,
 installation_hash text NOT NULL UNIQUE, app_id text NOT NULL CHECK(app_id IN ('im.maomao.yanlan.preview','im.maomao.yanlan.debug','im.maomao.yanlan')),
 token_hash text NOT NULL UNIQUE, token_ciphertext text NOT NULL, refresh_hash text NOT NULL,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), enabled boolean NOT NULL DEFAULT false,
 privacy text NOT NULL DEFAULT 'hidden' CHECK(privacy IN ('hidden','name','preview')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), invalidated_at timestamptz
);
CREATE INDEX android_push_owner_idx ON android_push_device_v1(owner_id,session_id);
--> statement-breakpoint
CREATE TABLE android_notification_v1 (
 id text PRIMARY KEY, owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 source text NOT NULL CHECK(source IN ('wakeup','test')),
 wakeup_run_id text REFERENCES wakeup_run_v1(id) ON DELETE SET NULL,
 generation_id text REFERENCES generation(id) ON DELETE SET NULL,
 agent_id text, conversation_id text,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '1 hour',
 UNIQUE(wakeup_run_id)
);
--> statement-breakpoint
CREATE TABLE android_push_outbox_v1 (
 id text PRIMARY KEY, event_id text NOT NULL REFERENCES android_notification_v1(id) ON DELETE CASCADE,
 device_id text NOT NULL REFERENCES android_push_device_v1(id),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','leased','accepted','cancelled','failed','expired')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), available_at timestamptz NOT NULL DEFAULT now(),
 lease_token text, lease_until timestamptz, accepted_at timestamptz, received_at timestamptz, displayed_at timestamptz, opened_at timestamptz,
 error_code text, fcm_message_id text, created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(event_id,device_id)
);
CREATE INDEX android_push_pending_idx ON android_push_outbox_v1(available_at) WHERE status IN ('pending','leased');
--> statement-breakpoint
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='yanlan-v03') THEN
  GRANT SELECT,INSERT,UPDATE ON android_push_device_v1,android_notification_v1,android_push_outbox_v1 TO "yanlan-v03";
 END IF;
END $$;
