-- Additive: keep all 0031 events and receipts; no historical notification backfill.
CREATE TABLE conversation_read_v1 (
 owner_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
 conversation_id text NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
 read_seq integer NOT NULL DEFAULT 0 CHECK(read_seq>=0),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,conversation_id)
);
ALTER TABLE android_notification_v1 DROP CONSTRAINT android_notification_v1_source_check;
ALTER TABLE android_notification_v1 ADD CONSTRAINT android_notification_v1_source_check CHECK(source IN ('wakeup','test','generation'));
ALTER TABLE android_notification_v1 ADD COLUMN last_message_seq integer;
CREATE UNIQUE INDEX android_notification_generation_uq ON android_notification_v1(generation_id) WHERE generation_id IS NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='yanlan-v03') THEN
  GRANT SELECT,INSERT,UPDATE ON conversation_read_v1 TO "yanlan-v03";
 END IF;
END $$;
