ALTER TABLE social_person_v03 ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK(version > 0);
--> statement-breakpoint
ALTER TABLE social_event_v03 ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK(version > 0);
