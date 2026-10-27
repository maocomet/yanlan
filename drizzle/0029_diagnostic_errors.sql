-- Additive, metadata-only error journal. No transcripts, request bodies or arbitrary exception messages.
CREATE TABLE diagnostic_error_v1 (
 id text PRIMARY KEY,
 owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(),
 event jsonb NOT NULL CONSTRAINT diagnostic_error_event_check CHECK (jsonb_typeof(event)='object' AND octet_length(event::text)<=16384)
);
--> statement-breakpoint
CREATE INDEX diagnostic_error_owner_time_idx ON diagnostic_error_v1(owner_id,created_at DESC);
--> statement-breakpoint
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='yanlan-v03') THEN
  GRANT SELECT,INSERT,DELETE ON diagnostic_error_v1 TO "yanlan-v03";
 END IF;
END $$;
